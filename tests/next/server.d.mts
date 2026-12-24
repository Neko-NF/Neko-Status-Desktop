export interface Received {
  method: string;
  route: string;
  auth?: string;
  data: Record<string, unknown>;
  image?: File;
  fields?: string[];
}
export function startServer(params?: {
  port?: number;
  latency?: number;
  scenarios?: string[];
  onRequest?: (item: Received) => void;
}): Promise<{
  origin: string;
  key: string;
  counts: { reports: number; confirmed: number; images: number; exits: number };
  setConflict(value: boolean): void;
  setOffline(value: boolean): void;
  close(): Promise<void>;
}>;
