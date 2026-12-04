import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteCommand, DynamoDBDocumentClient, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";

// API Gateway closes a WebSocket after 2 hours at most, so a row can't outlive its connection by much
export const CONNECTION_TTL_SECONDS = 2 * 60 * 60;

export interface Connection {
  connectionId: string;
  eventId: string; // the one event this browser watches
  connectedAt: number;
  expiresAt: number; // TTL: DynamoDB deletes the row even if $disconnect never arrives
}

export interface ConnectionRepo {
  add(connection: Connection): Promise<void>;
  remove(connectionId: string): Promise<void>;
  // Every connection watching this event (used by the broadcaster in 4b)
  listByEvent(eventId: string): Promise<string[]>;
}

export class DynamoConnectionRepo implements ConnectionRepo {
  private readonly doc: DynamoDBDocumentClient;
  private readonly table: string;

  constructor(table: string, client: DynamoDBClient = new DynamoDBClient({})) {
    this.table = table;
    this.doc = DynamoDBDocumentClient.from(client);
  }

  async add(connection: Connection): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: connection }));
  }

  async remove(connectionId: string): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { connectionId } }));
  }

  async listByEvent(eventId: string): Promise<string[]> {
    const ids: string[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          IndexName: "byEvent",
          KeyConditionExpression: "eventId = :e",
          ExpressionAttributeValues: { ":e": eventId },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of page.Items ?? []) ids.push(String(item.connectionId));
      start = page.LastEvaluatedKey;
    } while (start);
    return ids;
  }
}
