import { broadcast, type SeatStreamRecord } from "../lib/broadcast.ts";
import { DynamoConnectionRepo } from "../lib/connections.ts";
import { ApiGatewayPusher } from "../lib/pusher.ts";

const repo = new DynamoConnectionRepo(process.env.CONNECTIONS_TABLE ?? "");
const pusher = new ApiGatewayPusher(process.env.WS_ENDPOINT ?? "");

// Invoked by the seats table's stream (this region's replica). If looking up viewers fails, the error
// is thrown so the stream retries the batch; failed pushes to individual viewers never are.
export const handler = async (event: { Records?: SeatStreamRecord[] }) => {
  const summary = await broadcast(event.Records ?? [], repo, pusher);
  console.log(JSON.stringify({ msg: "broadcast", ...summary }));
  return summary;
};