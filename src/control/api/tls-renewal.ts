/**
 * HTTPS listener startup and periodic TLS certificate renewal for the control-plane API, with exponential backoff on
 * load or bind failures while plain HTTP stays available.
 */
import type { Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import type { Certificate } from "../../node-base/tailscaled.ts";
import { listenHttp, type makeHttpServer } from "./http-server.ts";

export interface HttpsOptions {
  port: number;
  certificate(): Promise<Certificate>;
  renewalMs?: number;
  retryMs?: number;
}

export interface HttpsState {
  status: "disabled" | "waiting" | "ready" | "degraded";
  error: string | null;
  nextAttemptAt: number | null;
}

export interface TlsRenewalOptions {
  https?: HttpsOptions | undefined;
  host: string;
  makeServer(certificate: Certificate): ReturnType<typeof makeHttpServer>;
}

export function startTlsRenewal(options: TlsRenewalOptions) {
  const { https, host, makeServer } = options;
  const httpsState: HttpsState = { status: https ? "waiting" : "disabled", error: null, nextAttemptAt: null };
  let secure: ReturnType<typeof makeHttpServer> | null = null;
  let renewal: ReturnType<typeof setTimeout> | null = null;
  let retryMs = https?.retryMs ?? 1000;
  let stopping = false;

  function scheduleCertificate(delay: number) {
    httpsState.nextAttemptAt = Date.now() + delay;
    renewal = setTimeout(() => { void refreshCertificate(); }, delay);
    renewal.unref();
  }

  async function refreshCertificate() {
    if (stopping || !https) return;
    httpsState.nextAttemptAt = null;
    try {
      const certificate = await https.certificate();
      if (stopping) return;
      if (secure) {
        (secure as HttpsServer).setSecureContext(certificate);
      } else {
        const listener = makeServer(certificate);
        secure = listener;
        try {
          await listenHttp(listener, https.port, host);
        } catch (err) {
          listener.close();
          secure = null;
          throw err;
        }
      }
      if (stopping) { secure?.close(); return; }
      httpsState.status = "ready";
      httpsState.error = null;
      retryMs = https.retryMs ?? 1000;
      scheduleCertificate(https.renewalMs ?? 12 * 60 * 60 * 1000);
    } catch (err) {
      if (stopping) return;
      httpsState.status = secure ? "degraded" : "waiting";
      httpsState.error = (err as Error).message;
      console.error(`dashboard HTTPS ${secure ? "renewal" : "startup"} failed: ${httpsState.error}; HTTP remains available; retrying in ${retryMs}ms`);
      scheduleCertificate(retryMs);
      retryMs = Math.min(retryMs * 2, 60_000);
    }
  }

  if (https) void refreshCertificate();

  return {
    state: (): HttpsState => ({ ...httpsState }),
    port: (): number | undefined => secure?.listening ? (secure.address() as AddressInfo).port : undefined,
    server: () => secure,
    stop() {
      stopping = true;
      if (renewal) clearTimeout(renewal);
    },
  };
}
