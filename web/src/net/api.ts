/** Server metadata returned by `GET /api/web/meta`. */
export interface ServerMeta {
  serverName: string;
  wsPath: string;
  protocol: number;
  cdnBase: string;
  onlinePlayers: number;
  items: {
    loaded: boolean;
    version: number;
    count: number;
    hash: number;
    modifiedHash: number;
    url: string;
    compressedUrl: string;
    byteLength: number;
    compressedByteLength: number;
  };
}

export interface AuthPlayer {
  id: number;
  name: string;
  displayName: string;
  gems: number;
  level: number;
  roleId: number;
  skinColor: number;
}

export interface AuthSession {
  sessionToken: string;
  expiresAt: string;
  wsPath: string;
  player: AuthPlayer;
}

const TOKEN_STORAGE_KEY = "gs_web_session_token";

export function loadStoredToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function saveStoredToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
    else localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const payload = (await res.json().catch(() => ({}))) as { status?: string; message?: string } & T;
  if (!res.ok || payload.status === "error") {
    throw new Error(payload.message || `Request failed (${res.status})`);
  }
  return payload;
}

/** Fetches server capabilities and versioned items.dat cache-busting metadata via relative URL. */
export function fetchServerMeta(): Promise<ServerMeta> {
  return jsonRequest<ServerMeta>("/api/web/meta");
}

/** Authenticates an existing GrowID and returns an opaque session token for WebSocket login. */
export function apiLogin(growId: string, password: string): Promise<AuthSession> {
  return jsonRequest<AuthSession>("/api/web/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ growId, password }),
  });
}

/** Registers a new GrowID and returns an opaque session token for WebSocket login. */
export function apiRegister(growId: string, password: string, confirmPassword: string): Promise<AuthSession> {
  return jsonRequest<AuthSession>("/api/web/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ growId, password, confirmPassword }),
  });
}

/** Validates an existing saved session token before opening a WebSocket. */
export async function apiCheckSession(token: string): Promise<AuthSession | null> {
  const res = await fetch("/api/web/session", {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { expiresAt: string; wsPath: string; player: AuthPlayer };
  return {
    sessionToken: token,
    expiresAt: data.expiresAt,
    wsPath: data.wsPath,
    player: data.player,
  };
}

/** Revokes a session token server-side. */
export async function apiLogout(token: string): Promise<void> {
  await fetch("/api/web/logout", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {});
}
