import {randomBytes} from 'node:crypto';
import type {IncomingMessage,Server as HttpServer} from 'node:http';
import type {Duplex} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import {WebSocket,WebSocketServer,type RawData} from 'ws';
import type {FastifyInstance} from 'fastify';
import {asrConsent,asrFormat,asrTracks,maxAsrSegmentMs,type AsrBinding} from '../../contracts/asr.js';
import {DomainError} from '../../contracts/errors.js';
import {isUuid} from '../../contracts/meeting-events.js';
import type {Principal} from '../authz/permissions.js';
import type {BudgetService} from '../data/budget-service.js';
import {FrameSequence} from './frames.js';
import {record,TranscriptMapper,type AsrProfile,type AsrProvider,type OpenProvider} from './fun-asr.js';
import type {AsrAccess} from './access.js';
import {profileDigest,ticketDigest,ticketLimit,ticketTtl,totalTicketLimit,userTicketLimit,
  type SharedTicketStore,type TicketBinding} from './tickets.js';

type Ticket=TicketBinding&{authenticate:()=>Promise<Principal>};
type SharedSessions={store:SharedTicketStore;identify:(token:string)=>Promise<{principal:Principal;sessionId:string}>;
  authenticate:(sessionId:string)=>Promise<Principal>};
type RelayDeps={authenticate:(token:string)=>Promise<Principal>;access:AsrAccess;
  budget:Pick<BudgetService,'reserve'|'release'|'markForReview'|'settle'>;
  profile:(principal:Principal)=>Promise<AsrProfile>;provider:(profile:AsrProfile)=>Promise<OpenProvider>;shared?:SharedSessions};
const tokenFrom=(req:IncomingMessage)=>/^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(req.headers.authorization??'')?.[1];
const relayPath='/v1/asr/relay';
const segmentsBudget=BigInt(maxAsrSegmentMs/1000+5);
const maxSocketQueue=128*1024;
const codeFor=(e:unknown)=>e instanceof DomainError?e.code:'ASR_INTERNAL';

export class AsrRelay{
  private readonly tickets=new Map<string,Ticket&{expires:number}>();
  private readonly server=new WebSocketServer({noServer:true,maxPayload:8192,perMessageDeflate:false});
  private readonly running=new Set<Promise<void>>();
  private readonly pendingUpgrades=new Set<Duplex>();
  private stopping=false;
  constructor(private readonly deps:RelayDeps){}

  register(app:FastifyInstance){
    app.post<{Params:{meetingId:string};Body:Omit<AsrBinding,'meetingId'>&{consentVersion:string}}>('/v1/meetings/:meetingId/asr-tickets',{
      schema:{params:{type:'object',required:['meetingId'],properties:{meetingId:{type:'string',format:'uuid'}}},
        body:{type:'object',additionalProperties:false,required:['trackId','streamId','captureEpoch','consentVersion'],properties:{
          trackId:{type:'string',enum:asrTracks},streamId:{type:'string',format:'uuid'},captureEpoch:{type:'integer',minimum:1,maximum:4294967295},
          consentVersion:{type:'string',const:asrConsent}}}}
    },async(request,reply)=>{
      const accessToken=tokenFrom(request.raw);
      if(!accessToken)return reply.code(401).send({code:'UNAUTHENTICATED'});
      reply.header('Cache-Control','no-store');
      try{
        const {trackId,streamId,captureEpoch}=request.body,meetingId=request.params.meetingId;
        if(!isUuid(streamId)||!isUuid(meetingId))throw new DomainError('ASR_PROTOCOL','流或会议标识无效');
        const shared=this.deps.shared;
        const session=await (shared?shared.identify(accessToken):this.deps.authenticate(accessToken).then(principal=>({principal,sessionId:''})));
        const {principal}=session;
        const generation=await this.meetingGeneration(principal,meetingId);
        const profile=await this.deps.profile(principal);
        if(this.stopping)throw ticketLimit();
        const ticket=randomBytes(32).toString('base64url'),key=ticketDigest(ticket);
        const binding={binding:{trackId,streamId,captureEpoch,meetingId},userId:principal.userId,tenantId:principal.tenantId,
          generation,profileHash:profileDigest(profile)};
        if(shared){
          try{await shared.store.issue(key,{...binding,sessionId:session.sessionId});}
          catch(error){if(error instanceof DomainError)throw error;throw new DomainError('ASR_TICKET_UNAVAILABLE','实时转写票据暂不可用',503);}
        }else{
          const now=Date.now();
          for(const [key,ticket] of this.tickets)if(ticket.expires<=now)this.tickets.delete(key);
          const held=[...this.tickets.values()].filter(t=>t.userId===principal.userId).length;
          if(held>=userTicketLimit||this.tickets.size>=totalTicketLimit)throw ticketLimit();
          this.tickets.set(key.toString('hex'),{...binding,authenticate:()=>this.deps.authenticate(accessToken),expires:now+ticketTtl*1000});
        }
        return {ticket,expiresIn:ticketTtl,path:relayPath};
      }catch(error){
        if(error instanceof DomainError)return reply.code(error.statusCode).send({code:error.code,message:error.message});
        throw error;
      }
    });
    const http=app.server as HttpServer;
    http.on('upgrade',this.upgrade);
    app.addHook('preClose',async()=>{
      this.stopping=true;http.off('upgrade',this.upgrade);this.tickets.clear();
      for(const socket of this.pendingUpgrades)socket.destroy();
      for(const peer of this.server.clients)peer.terminate();
      await Promise.allSettled(this.running);
      this.server.close();
    });
  }

  private async meetingGeneration(p:Principal,meetingId:string){
    if(this.deps.access.generation)return this.deps.access.generation(p,meetingId);
    await this.deps.access.check(p,meetingId);
    return '0';
  }

  private async redeem(token:string):Promise<Ticket|undefined>{
    const key=ticketDigest(token),shared=this.deps.shared;
    if(shared){
      const ticket=await shared.store.redeem(key);
      return ticket&&{...ticket,authenticate:()=>shared.authenticate(ticket.sessionId)};
    }
    const hash=key.toString('hex'),ticket=this.tickets.get(hash);
    this.tickets.delete(hash);
    return ticket&&ticket.expires>Date.now()?ticket:undefined;
  }

  private upgrade=(request:IncomingMessage,socket:Duplex,head:Buffer)=>{
    const deny=(status:string)=>socket.end('HTTP/1.1 '+status+'\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const socketError=()=>socket.destroy();socket.on('error',socketError);
    if(request.url!==relayPath){deny('404 Not Found');return;}
    if(this.stopping||this.running.size+this.pendingUpgrades.size>=6){deny('503 Service Unavailable');return;}
    const token=tokenFrom(request);
    if(!token||request.headers.origin!==undefined){deny('401 Unauthorized');return;}
    if(request.method!=='GET'||request.headers.upgrade?.toLowerCase()!=='websocket'||request.headers['sec-websocket-version']!=='13'||
      typeof request.headers['sec-websocket-key']!=='string'||!/^[+/A-Za-z0-9]{22}==$/.test(request.headers['sec-websocket-key'])||
      request.headers['sec-websocket-protocol']!==undefined){deny('400 Bad Request');return;}
    this.pendingUpgrades.add(socket);
    let timedOut=false;
    const deadline=setTimeout(()=>{timedOut=true;if(!socket.destroyed)deny('503 Service Unavailable');},5000);deadline.unref();
    void this.redeem(token).then(ticket=>{
      if(socket.destroyed||timedOut)return;
      if(this.stopping){deny('503 Service Unavailable');return;}
      if(!ticket){deny('401 Unauthorized');return;}
      socket.off('error',socketError);
      this.server.handleUpgrade(request,socket,head,peer=>{
        const work=this.session(peer,ticket);
        this.running.add(work);
        void work.finally(()=>this.running.delete(work)).catch(()=>{});
      });
    }).catch(()=>{if(!socket.destroyed&&!timedOut)deny('503 Service Unavailable');}).finally(()=>{
      clearTimeout(deadline);this.pendingUpgrades.delete(socket);
    });
  };

  private async session(peer:WebSocket,ticket:Ticket){
    const lifetime=new AbortController();
    const frames=new FrameSequence(),mapper=new TranscriptMapper(ticket.binding);
    let release:(()=>Promise<void>)|undefined,reservationId:string|undefined,upstream:AsrProvider|undefined;
    let billingProfile:AsrProfile|undefined;
    let billable=false,settled=false,queued=0,closing=false,opened=false,finishing=false;
    let init:Promise<void>|undefined, pending:Promise<void>=Promise.resolve(), checking=false;
    let lastPacketAt=performance.now();
    const fail=(error:unknown)=>{
      if(closing)return;closing=true;
      if(peer.readyState===WebSocket.OPEN){peer.send(JSON.stringify({type:'error',code:codeFor(error)}));peer.close(1011,'relay stopped');}
      lifetime.abort();upstream?.close();
    };
    const write=(value:unknown)=>{
      if(peer.readyState!==WebSocket.OPEN||peer.bufferedAmount>maxSocketQueue)
        throw new DomainError('ASR_CLIENT_BACKPRESSURE','转写客户端接收过慢');
      peer.send(JSON.stringify(value));
    };
    const authorizeAgain=async()=>{
      const p=await ticket.authenticate();
      if(p.userId!==ticket.userId||p.tenantId!==ticket.tenantId)
        throw new DomainError('UNAUTHENTICATED','账号已变化',401);
      if(await this.meetingGeneration(p,ticket.binding.meetingId)!==ticket.generation)
        throw new DomainError('ASR_CAPTURE_FENCED','会议已暂停过，请开启新转写流',409);
      const live=await this.deps.profile(p);
      if(!profileDigest(live).equals(ticket.profileHash))
        throw new DomainError('ASR_PROFILE_CHANGED','转写配置已变更，请重新连接',409);
      lifetime.signal.throwIfAborted();
      return {principal:p,profile:live};
    };
    const failure=()=>new DomainError('ASR_PROTOCOL','不支持的实时转写命令');
    peer.once('close',()=>{closing=true;lifetime.abort();upstream?.close();});
    peer.on('error',fail);
    const expired=setTimeout(()=>fail(new DomainError('ASR_STREAM_LIMIT','转写流已到时间上限')),maxAsrSegmentMs+35_000);
    const watch=setInterval(()=>{
      if(closing)return;
      if(!opened&&!init&&performance.now()-lastPacketAt>6000||opened&&!finishing&&performance.now()-lastPacketAt>14000){
        fail(new DomainError('ASR_IDLE','实时音频流已空闲'));return;
      }
      if(checking||!opened)return;
      checking=true;void authorizeAgain().catch(fail).finally(()=>{checking=false;});
    },4000);
    const setup=async()=>{
      const {principal,profile}=await authorizeAgain();billingProfile=profile;
      release=await this.deps.access.claim(principal,ticket.binding);
      lifetime.signal.throwIfAborted();
      const reservation=await this.deps.budget.reserve(principal.tenantId,ticket.binding.meetingId,
        segmentsBudget*profile.rateMicros,'asr:'+ticket.binding.streamId,300);
      reservationId=reservation.reservationId;
      const provider=await this.deps.provider(profile);
      lifetime.signal.throwIfAborted();
      upstream=provider(profile,value=>{
        if(closing||frames.startMs===undefined)return;
        const update=mapper.map(value,frames.startMs,frames.sentMs);
        if(update)write({type:'transcript',update});
      });
      void upstream.finished.catch(fail);
      await upstream.ready;
      lifetime.signal.throwIfAborted();
      opened=true;lastPacketAt=performance.now();
      write({type:'ready',streamId:ticket.binding.streamId,maxAudioMs:maxAsrSegmentMs});
    };
    peer.on('message',(data:RawData,binary)=>{
      if(closing)return;
      const raw=Buffer.isBuffer(data)?data:Array.isArray(data)?Buffer.concat(data):Buffer.from(data);
      if(!binary){
        try{
          if(raw.length>2048)throw failure();
          const command=record(JSON.parse(raw.toString()));
          if(!init&&command?.type==='open'){
            const format=record(command.format);
            if(command.streamId!==ticket.binding.streamId||command.trackId!==ticket.binding.trackId||command.captureEpoch!==ticket.binding.captureEpoch||
              format?.sampleRate!==asrFormat.sampleRate||format.channels!==1||format.encoding!==asrFormat.encoding)throw failure();
            init=setup();void init.catch(fail);return;
          }
          if(!opened||finishing||command?.type!=='finish'||typeof command.lastSeq!=='number'||!Number.isSafeInteger(command.lastSeq)||
            command.lastSeq<0||command.lastSeq!==frames.lastSeq)throw failure();
          finishing=true;
          pending=pending.then(async()=>{
            lifetime.signal.throwIfAborted();
            await upstream!.finish();
            const usage=await Promise.race([upstream!.finished,delay(5000,undefined,{signal:lifetime.signal}).then(()=>{
              throw new DomainError('ASR_FINISH_TIMEOUT','未收到服务商结束回执');
            })]);
            if(billable&&usage.durationSeconds!==null&&usage.durationSeconds>=Math.floor(frames.sentMs/1000)){
              const seconds=BigInt(usage.durationSeconds);
              await this.deps.budget.settle(ticket.tenantId,{reservationId:reservationId!,provider:'bailian',
                model:billingProfile!.model,inputUnits:seconds,outputUnits:0n,amountMicros:seconds*billingProfile!.rateMicros,
                idempotencyKey:'asr-usage:'+ticket.binding.streamId});
              settled=true;
            }
            write({type:'finished',billing:billable?(settled?'SETTLED':'REVIEW'):'NO_AUDIO'});
            closing=true;peer.close(1000,'finished');lifetime.abort();
          });
          void pending.catch(fail);
        }catch(error){fail(error instanceof DomainError?error:failure());}
        return;
      }
      try{
        if(!opened||finishing||queued>=32)throw failure();
        const pcm=frames.accept(raw);
        queued++;lastPacketAt=performance.now();
        pending=pending.then(async()=>{
          try{
            lifetime.signal.throwIfAborted();
            if(!billable){
              const providerRequestId=upstream?.providerRequestId;
              await this.deps.budget.markForReview(reservationId!,ticket.tenantId,{provider:'bailian',model:billingProfile!.model,
                ...(providerRequestId?{providerRequestId}:{})});
              billable=true;
            }
            lifetime.signal.throwIfAborted();
            await upstream!.send(pcm);
          }finally{queued--;pcm.fill(0);}
        });
        void pending.catch(fail);
      }catch(error){fail(error);}
    });
    try{
      await new Promise<void>(resolve=>{
        if(lifetime.signal.aborted)resolve();else lifetime.signal.addEventListener('abort',()=>resolve(),{once:true});
      });
      await init?.catch(()=>{});
      await pending.catch(()=>{});
      if(reservationId&&!billable)await this.deps.budget.release(reservationId,ticket.tenantId);
    }finally{
      clearInterval(watch);clearTimeout(expired);upstream?.close();
      await release?.();
    }
  }
}
