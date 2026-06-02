export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ShipClientOptions = {
  baseUrl?: string;
  token: string;
  fetch?: typeof fetch;
};

export type ShipTokenSet = {
  accessToken: string;
  refreshToken?: string;
  tokenType: 'Bearer';
  expiresAt: string;
  scope: string[];
  tokenId?: string;
};

export interface ITokenStore {
  save(tokens: ShipTokenSet): Promise<void>;
  load?(): Promise<ShipTokenSet | null>;
  clear?(): Promise<void>;
}

export type DeviceLoginPrompt = {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  expiresIn: number;
  interval: number;
};

export type DeviceLoginOptions = {
  baseUrl?: string;
  clientId: string;
  scope?: string[];
  tokenStore: ITokenStore;
  fetch?: typeof fetch;
  onVerificationRequired?: (prompt: DeviceLoginPrompt) => void | Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
};

export type ShipMe = {
  app: {
    id: string;
    clientId: string;
    name: string;
  };
  user: {
    id: string;
    email: string;
    name: string;
  };
  workspace: {
    id: string;
    name: string;
    role: string;
  };
  scopes: string[];
  token_id: string;
  request_id: string;
};

export type ShipDocument = {
  id: string;
  document_type: 'wiki';
  title: string;
  content: JsonValue | unknown;
  created_at: string;
  updated_at: string;
};

export type ListDocumentsOptions = {
  limit?: number;
  cursor?: string;
};

export type ListDocumentsResponse = {
  data: ShipDocument[];
  next_cursor: string | null;
};

export type CreateDocumentInput = {
  title?: string;
  content?: unknown;
};
