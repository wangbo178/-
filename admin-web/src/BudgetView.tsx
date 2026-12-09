import {useEffect,useState} from 'react';
import {Alert,Button,Card,Checkbox,Form,Input,Modal,Select,Space,Table,Typography} from 'antd';
import {PermissionGate} from './PermissionGate';
import {allowsAdmin} from '../../contracts/admin-access.js';
import {tenantIdPattern,type BudgetConflict,type BudgetCorrection,type BudgetCorrectionInput,type BudgetEvidenceInput,type BudgetLimitInput,
  type BudgetOverview,type BudgetPeriod,type BudgetReview,type BudgetUsage} from '../../contracts/admin-budget.js';

type Props={rpc:<T>(path:string,init?:RequestInit)=>Promise<T>;permissions:ReadonlySet<string>;initialTenant:string};
const money=(value:string|null)=>{
  if(value===null)return '未配置';
  const n=BigInt(value),abs=n<0n?-n:n;
  return `${n<0n?'−':''}¥${abs/1_000_000n}.${String(abs%1_000_000n).padStart(6,'0')}`;
};
const moneyRef=(value:string)=>{
  if(!/^(0|[1-9]\d{0,13})(\.\d{1,6})?$/.test(value))throw new Error('请输入最多六位小数的非负金额');
  const [yuan,fraction='']=value.split('.') as [string,string?];
  return String(BigInt(yuan)*1_000_000n+BigInt(fraction.padEnd(6,'0')));
};
const yuan=(value:string)=>money(value).slice(1);
const json=(method:string,body:object):RequestInit=>({method,body:JSON.stringify(body)});
const required=[{required:true,message:'必填'}];
type PeriodForm={periodStart:string;periodEnd:string;limitYuan:string;enabled:boolean};
type ReceiptForm={provider:string;model:string;receiptRef:string;outcome:'CHARGED'|'NOT_CHARGED';amountYuan?:string;inputUnits?:string;outputUnits?:string};
type CorrectionForm={receiptRef:string;reason:BudgetCorrectionInput['reason'];correctedYuan:string};
const correctionReason:Record<BudgetCorrectionInput['reason'],string>={SUPPLIER_CORRECTION:'供应商更正回执',VERIFIED_STATEMENT:'核实后的最终账单'};

export function BudgetView({rpc,permissions,initialTenant}:Props){
  const [tenant,setTenant]=useState(initialTenant),[selected,setSelected]=useState(initialTenant),[snapshot,setSnapshot]=useState<BudgetOverview>();
  const [error,setError]=useState(''),[busy,setBusy]=useState(false),[revision,refresh]=useState(0);
  const [period,setPeriod]=useState<BudgetPeriod|'new'>(),[review,setReview]=useState<BudgetReview>(),[showExport,setShowExport]=useState(false);
  const [limitForm]=Form.useForm<PeriodForm>(),[receiptForm]=Form.useForm<ReceiptForm>(),[exportForm]=Form.useForm<{start:string;end:string}>();
  const [correction,setCorrection]=useState<{entry:BudgetConflict;commandId:string}>(),[correctionForm]=Form.useForm<CorrectionForm>();
  const outcome=Form.useWatch('outcome',receiptForm);
  const base='/v1/admin/budget/'+encodeURIComponent(selected);
  const valid=new RegExp(tenantIdPattern);
  useEffect(()=>{
    if(!new RegExp(tenantIdPattern).test(selected))return;
    const c=new AbortController();
    void rpc<BudgetOverview>(base,{signal:c.signal}).then(value=>{if(!c.signal.aborted)setSnapshot(value);}).catch(e=>{
      if(!c.signal.aborted){setSnapshot(undefined);setError(e instanceof Error?e.message:'无法读取预算');}
    });
    return()=>c.abort();
  },[rpc,selected,base,revision]);
  const switchTenant=()=>{
    if(!valid.test(tenant)||busy)return;
    if(tenant!==selected){setSnapshot(undefined);setSelected(tenant);setPeriod(undefined);setReview(undefined);setShowExport(false);setCorrection(undefined);}
    setError('');refresh(n=>n+1);
  };
  const submit=async(change:()=>Promise<void>)=>{
    if(busy)return;
    setBusy(true);setError('');
    try{await change();refresh(n=>n+1);}catch(e){setError(e instanceof Error?e.message:'操作失败');}
    finally{setBusy(false);}
  };
  function openPeriod(value:BudgetPeriod|'new'){
    limitForm.resetFields();
    limitForm.setFieldsValue(value==='new'?{periodStart:snapshot?.date,periodEnd:snapshot?.date,enabled:true}:
      {periodStart:value.periodStart,periodEnd:value.periodEnd,limitYuan:yuan(value.limitMicros),enabled:value.enabled});
    setPeriod(value);
  }
  function openReview(entry:BudgetReview){
    receiptForm.resetFields();receiptForm.setFieldsValue({provider:entry.provider??'',model:entry.model??'',outcome:'CHARGED',
      inputUnits:entry.auditUsage?.inputUnits??'',outputUnits:entry.auditUsage?.outputUnits??'',
      receiptRef:entry.providerRequestId??''});setReview(entry);
  }
  const savePeriod=(values:PeriodForm)=>void submit(async()=>{
    if(!period||!allowsAdmin(permissions,'budgetWrite'))return;
    const body:BudgetLimitInput={periodStart:period==='new'?values.periodStart:period.periodStart,periodEnd:values.periodEnd,
      limitMicros:moneyRef(values.limitYuan),enabled:values.enabled,expectedVersion:period==='new'?null:period.version};
    await rpc(base+'/periods',json('PUT',body));setPeriod(undefined);
  });
  const saveReceipt=(values:ReceiptForm)=>void submit(async()=>{
    if(!review||!allowsAdmin(permissions,'budgetReconcile'))return;
    const charged=values.outcome==='CHARGED';
    const body:BudgetEvidenceInput={reservationId:review.reservationId,provider:review.provider??values.provider,model:review.model??values.model,
      receiptRef:review.providerRequestId??values.receiptRef,outcome:values.outcome,amountMicros:charged?moneyRef(values.amountYuan??''):'0',
      inputUnits:charged?values.inputUnits||'0':'0',outputUnits:charged?values.outputUnits||'0':'0'};
    await rpc(base+'/reviews',json('POST',body));setReview(undefined);
  });
  function openCorrection(entry:BudgetConflict){
    correctionForm.resetFields();setError('');setCorrection({entry,commandId:crypto.randomUUID()});
  }
  const saveCorrection=(values:CorrectionForm)=>void submit(async()=>{
    if(!correction||!allowsAdmin(permissions,'budgetCorrect'))return;
    const {entry,commandId}=correction;
    if(entry.bookedMicros===undefined||entry.heldMicros===undefined)return;
    const body:BudgetCorrectionInput={commandId,reservationId:entry.reservationId,expectedState:entry.state,
      expectedBookedMicros:entry.bookedMicros,expectedHeldMicros:entry.heldMicros,correctedMicros:moneyRef(values.correctedYuan),
      receiptRef:values.receiptRef.trim(),reason:values.reason};
    await rpc(base+'/corrections',json('POST',body));setCorrection(undefined);
  });
  const exportUsage=(values:{start:string;end:string})=>void submit(async()=>{
    if(!allowsAdmin(permissions,'budgetExport'))return;
    const result=await rpc(base+'/export',json('POST',values));
    const blob=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json'}));
    const link=document.createElement('a');link.href=blob;link.download='raccoon-usage.json';link.click();
    setTimeout(()=>URL.revokeObjectURL(blob),1000);setShowExport(false);
  });
  const low=snapshot?.activePeriod&&snapshot.availableMicros!==null&&BigInt(snapshot.availableMicros)*5n<=BigInt(snapshot.activePeriod.limitMicros);
  return <>
    <div className="page-heading"><Typography.Title level={2}>预算与用量</Typography.Title>
      <Typography.Text type="secondary">查看租户预算、实际费用和供应商待核对款项</Typography.Text></div>
    <Space direction="vertical" style={{width:'100%'}} size="middle">
      <Space><Input aria-label="预算租户 ID" value={tenant} maxLength={64} onChange={e=>setTenant(e.target.value)} onPressEnter={switchTenant}/>
        <Button disabled={!valid.test(tenant)} loading={busy} onClick={switchTenant}>读取预算</Button></Space>
      {error&&<Alert showIcon type="error" message={error}/>}
      {snapshot&&<>
        {!snapshot.activePeriod&&<Alert showIcon type="warning" message="当前没有启用的预算周期"/>}
        {low&&<Alert showIcon type={BigInt(snapshot.availableMicros!)<=0n?'error':'warning'} message="当前周期可用额度不超过 20%"/>}
        <Card title={`${snapshot.tenantId} · ${snapshot.date}`}><Space wrap size="large">
          <Typography.Text>当期额度 {money(snapshot.activePeriod?.limitMicros??null)}</Typography.Text>
          <Typography.Text>已结算 {money(snapshot.settledMicros)}</Typography.Text>
          <Typography.Text>未发送预留 {money(snapshot.reservedMicros)}</Typography.Text>
          <Typography.Text>待核对 {money(snapshot.reviewMicros)}</Typography.Text>
          <Typography.Text strong>可用 {money(snapshot.availableMicros)}</Typography.Text>
        </Space></Card>
        <Card title="预算周期" extra={<PermissionGate permissions={permissions} capability="budgetWrite">
          <Button onClick={()=>openPeriod('new')}>新增周期</Button></PermissionGate>}>
          <Table<BudgetPeriod> rowKey="periodStart" size="small" dataSource={snapshot.periods} pagination={{pageSize:8}} columns={[
            {title:'开始日',dataIndex:'periodStart'},{title:'结束日',dataIndex:'periodEnd'},
            {title:'额度',dataIndex:'limitMicros',render:value=>money(value)},
            {title:'状态',dataIndex:'enabled',render:value=>value?'启用':'停用'},
            {title:'操作',render:(_,row)=><PermissionGate permissions={permissions} capability="budgetWrite">
              <Button type="link" onClick={()=>openPeriod(row)}>编辑额度</Button></PermissionGate>},
          ]}/>
        </Card>
        <Card title="待核对预留（最近可处理的 50 条）">
          <Table<BudgetReview> rowKey="reservationId" size="small" dataSource={snapshot.reviews} pagination={{pageSize:8}} scroll={{x:810}} columns={[
            {title:'预留编号',dataIndex:'reservationId'},
            {title:'供应商 / 模型',render:(_,row)=>[row.provider,row.model].filter(Boolean).join(' / ')||'旧记录无发送标签'},
            {title:'预留',dataIndex:'amountMicros',render:value=>money(value)},
            {title:'供应商审计用量',render:(_,row)=>row.auditUsage?.state==='OBSERVED'?
              `输入 ${row.auditUsage.inputUnits} / 输出 ${row.auditUsage.outputUnits}`:
              row.auditUsage?.state==='EXHAUSTED'?'未匹配，需人工核对':row.auditUsage?.state==='PENDING'?'待查询':'—'},
            {title:'状态',render:(_,row)=>row.evidenceState==='PENDING'?'已登记，待入账':row.eligible?'等待供应商证据':'调用核对窗口未结束'},
            {title:'操作',render:(_,row)=><PermissionGate permissions={permissions} capability="budgetReconcile">
              {row.eligible&&!row.evidenceState&&<Button type="link" onClick={()=>openReview(row)}>登记回执</Button>}
            </PermissionGate>},
          ]}/>
        </Card>
        {snapshot.conflicts.length>0&&<Card title="需人工核查的账目冲突">
          <Table<BudgetConflict> rowKey="reservationId" size="small" dataSource={snapshot.conflicts} pagination={{pageSize:8}} columns={[
            {title:'预留编号',dataIndex:'reservationId'},{title:'登记时间',dataIndex:'createdAt'},
            {title:'状态',dataIndex:'state',render:value=>value==='DISPUTED'?'入账后收到不一致的用量':'实时用量与回执不一致'},
            {title:'原始入账',render:(_,row)=>money(row.bookedMicros??null)},
            {title:'额外占用',render:(_,row)=>money(row.heldMicros??null)},
            {title:'操作',render:(_,row)=><PermissionGate permissions={permissions} capability="budgetCorrect">
              {row.canCorrect&&<Button type="link" onClick={()=>openCorrection(row)}>审核并更正</Button>}
            </PermissionGate>},
          ]}/>
        </Card>}
        {!!snapshot.corrections?.length&&<Card title="最近账目调整">
          <Table<BudgetCorrection> rowKey="correctionId" size="small" dataSource={snapshot.corrections} pagination={{pageSize:8}} columns={[
            {title:'登记时间',dataIndex:'createdAt'},{title:'归属日期',dataIndex:'budgetDate'},
            {title:'原始金额',render:(_,row)=>money(row.previousMicros)},
            {title:'核实金额',render:(_,row)=>money(row.correctedMicros)},
            {title:'调整差额',render:(_,row)=>money(row.deltaMicros)},
            {title:'原因',render:(_,row)=>correctionReason[row.reason]},
          ]}/>
        </Card>}
        <Card title="最近费用（最多 50 条）" extra={<PermissionGate permissions={permissions} capability="budgetExport">
          <Button onClick={()=>{exportForm.setFieldsValue({start:snapshot.date,end:snapshot.date});setShowExport(true);}}>按日期导出</Button>
        </PermissionGate>}>
          <Table<BudgetUsage> rowKey="usageId" size="small" dataSource={snapshot.usage} pagination={{pageSize:8}} columns={[
            {title:'数据库时间',dataIndex:'createdAt'},{title:'供应商',dataIndex:'provider'},{title:'模型',dataIndex:'model'},
            {title:'实际金额',dataIndex:'amountMicros',render:value=>money(value)},
            {title:'状态',dataIndex:'status',render:value=>value==='OVERAGE'?'超出预留':'已结算'},
          ]}/>
        </Card>
      </>}
    </Space>
    <PermissionGate permissions={permissions} capability="budgetWrite">
      <Modal title={period==='new'?'新增预算周期':'编辑预算周期'} open={!!period} onCancel={()=>setPeriod(undefined)}
        okText="保存" onOk={()=>limitForm.submit()} confirmLoading={busy} forceRender>
        {error&&<Alert type="error" message={error} />}
        <Form form={limitForm} layout="vertical" onFinish={savePeriod}>
          <Form.Item label="开始日" name="periodStart" rules={required}><Input type="date" disabled={period!=='new'}/></Form.Item>
          <Form.Item label="结束日" name="periodEnd" rules={required}><Input type="date"/></Form.Item>
          <Form.Item label="额度（元）" name="limitYuan" rules={required}><Input inputMode="decimal"/></Form.Item>
          <Form.Item name="enabled" valuePropName="checked"><Checkbox>启用本周期</Checkbox></Form.Item>
        </Form>
      </Modal>
    </PermissionGate>
    <PermissionGate permissions={permissions} capability="budgetReconcile">
      <Modal title="登记已核实的供应商回执" open={!!review} onCancel={()=>setReview(undefined)}
        okText="确认登记" onOk={()=>receiptForm.submit()} confirmLoading={busy} forceRender>
        <Alert type="info" message="仅录入已核实、可对应到该预留的回执编号。无法判定费用时请保留待核对。"/>
        {review?.auditUsage?.state==='OBSERVED'&&<Alert type="info" message="审计日志只确认用量。请另行核对供应商账单金额。"/>}
        {error&&<Alert type="error" message={error} />}
        <Form form={receiptForm} layout="vertical" onFinish={saveReceipt}>
          <Form.Item label="供应商" name="provider" rules={required}><Input disabled={!!review?.provider} maxLength={64}/></Form.Item>
          <Form.Item label="模型" name="model" rules={required}><Input disabled={!!review?.model} maxLength={128}/></Form.Item>
          <Form.Item label="供应商请求 / 回执编号" name="receiptRef" rules={required}><Input maxLength={160} disabled={!!review?.providerRequestId}/></Form.Item>
          <Form.Item label="核实结果" name="outcome" rules={required}><Select options={[{value:'CHARGED',label:'已收费'},{value:'NOT_CHARGED',label:'明确未收费'}]}/></Form.Item>
          {outcome==='CHARGED'&&<>
            <Form.Item label="实际金额（元）" name="amountYuan" rules={required}><Input inputMode="decimal"/></Form.Item>
            <Form.Item label="输入用量" name="inputUnits"><Input inputMode="numeric" placeholder="没有分项则留空"/></Form.Item>
            <Form.Item label="输出用量" name="outputUnits"><Input inputMode="numeric" placeholder="没有分项则留空"/></Form.Item>
          </>}
        </Form>
      </Modal>
    </PermissionGate>
    <PermissionGate permissions={permissions} capability="budgetCorrect">
      <Modal title="审核并更正账目" open={!!correction} onCancel={()=>setCorrection(undefined)}
        okText="确认登记调整" onOk={()=>correctionForm.submit()} confirmLoading={busy} forceRender>
        <Alert showIcon type="info" message={`原始入账 ${money(correction?.entry.bookedMicros??null)}；争议占用 ${money(correction?.entry.heldMicros??null)}`}
          description="请输入供应商最终确认的总额。原始账目保留，差额作为独立调整记录。"/>
        {error&&<Alert type="error" message={error} />}
        <Form form={correctionForm} layout="vertical" onFinish={saveCorrection}>
          <Form.Item label="更正依据" name="reason" rules={required}><Select options={Object.entries(correctionReason).map(([value,label])=>({value,label}))}/></Form.Item>
          <Form.Item label="新证据编号" name="receiptRef" rules={required}><Input maxLength={160}/></Form.Item>
          <Form.Item label="核实总额（元）" name="correctedYuan" rules={required}><Input inputMode="decimal"/></Form.Item>
        </Form>
      </Modal>
    </PermissionGate>
    <PermissionGate permissions={permissions} capability="budgetExport">
      <Modal title="导出脱敏用量" open={showExport} onCancel={()=>setShowExport(false)} okText="下载 JSON"
        onOk={()=>exportForm.submit()} confirmLoading={busy} forceRender>
        {error&&<Alert type="error" message={error} />}
        <Form form={exportForm} layout="vertical" onFinish={exportUsage}>
          <Form.Item label="起始日期" name="start" rules={required}><Input type="date"/></Form.Item>
          <Form.Item label="结束日期" name="end" rules={required}><Input type="date"/></Form.Item>
        </Form>
      </Modal>
    </PermissionGate>
  </>;
}
