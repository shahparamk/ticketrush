// Loaded at run time, so the same build works in every environment
export interface AppConfig {
  apiUrl: string;
  wsUrl?: string;
  eventId: string;
  eventName?: string;
  venue?: string;
  date?: string;
  // The waiting room. Written by Jenkins from the same Terraform switch (admission_required) that makes the
  // API require a pass, so the site and the API can never disagree. Missing = off.
  waitingRoom?: boolean;
}

export async function loadConfig(): Promise<AppConfig> {
  const res = await fetch("/config.json", { cache: "no-store" });
  if (!res.ok) throw new Error("config.json is missing (run: npm run config -- <apiUrl> <wssUrl>)");
  return (await res.json()) as AppConfig;
}