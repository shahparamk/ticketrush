import { ApiGatewayManagementApiClient, PostToConnectionCommand } from "@aws-sdk/client-apigatewaymanagementapi";
import type { Pusher, PushResult } from "./broadcast.ts";

// Pushes a message to one WebSocket connection through API Gateway's @connections API
export class ApiGatewayPusher implements Pusher {
  private readonly client: ApiGatewayManagementApiClient;

  // endpoint: https://<api-id>.execute-api.<region>.amazonaws.com/<stage>
  constructor(endpoint: string) {
    this.client = new ApiGatewayManagementApiClient({ endpoint });
  }

  async send(connectionId: string, data: string): Promise<PushResult> {
    try {
      await this.client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: new TextEncoder().encode(data) }));
      return "sent";
    } catch (err) {
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === "GoneException" || e.$metadata?.httpStatusCode === 410) return "gone"; // the browser has left
      throw err;
    }
  }
}