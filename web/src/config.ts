// Loaded at run time, so the same build works in every environment
export interface AppConfig {
  apiUrl: string;
  wsUrl?: string;
  eventId: string;
  eventName?: string;
  venue?: string;
  date?: string;
}

export async function loadConfig(): Promise<AppConfig> {
  const res = await fetch("/config.json", { cache: "no-store" });
  if (!res.ok) throw new Error("config.json is missing (run: npm run config -- <apiUrl> <wssUrl>)");
  return (await res.json()) as AppConfig;
}