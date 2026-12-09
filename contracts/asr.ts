export const asrConsent='live-transcription-v1';
export const asrTracks=['local_mic','remote_app','remote_device'] as const;
export type AsrTrack=typeof asrTracks[number];
export const asrFormat={sampleRate:16000,channels:1,encoding:'pcm16le'} as const;
export const maxAsrSegmentMs=120_000;
export type AsrBinding={meetingId:string;trackId:AsrTrack;streamId:string;captureEpoch:number};
export type TranscriptUpdate={trackId:AsrTrack;streamId:string;segmentId:string;providerUtteranceId:string;updateSeq:number;
  revision:number;final:boolean;startMs:number;endMs:number;text:string};
