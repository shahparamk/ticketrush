import type { SeatStatus } from "./api";

export type SeatDisplay = SeatStatus | "mine";

export interface SeatView {
  seatId: string;
  row: string;
  number: number;
  display: SeatDisplay;
}

const LABEL: Record<SeatDisplay, string> = {
  available: "available",
  held: "held by someone else",
  sold: "sold",
  mine: "held by you (click to release)",
};

export function SeatMap({ seats, busy, onSeat }: { seats: SeatView[]; busy: Set<string>; onSeat: (seat: SeatView) => void }) {
  const rows = new Map<string, SeatView[]>();
  for (const s of seats) rows.set(s.row, [...(rows.get(s.row) ?? []), s]);

  return (
    <div className="rows">
      {[...rows]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([row, list]) => (
          <div className="row" key={row}>
            <span className="row-label">{row}</span>
            {list
              .sort((a, b) => a.number - b.number)
              .map((s) => (
                <button
                  key={s.seatId}
                  className={`seat ${s.display}${busy.has(s.seatId) ? " busy" : ""}`}
                  disabled={s.display === "held" || s.display === "sold"}
                  title={`${s.seatId}: ${LABEL[s.display]}`}
                  aria-label={`Seat ${s.seatId}, ${LABEL[s.display]}`}
                  onClick={() => onSeat(s)}
                >
                  {s.number}
                </button>
              ))}
          </div>
        ))}
    </div>
  );
}

export function Legend() {
  return (
    <div className="legend">
      <span><i className="seat-key available" /> Available</span>
      <span><i className="seat-key mine" /> Yours</span>
      <span><i className="seat-key held" /> Held</span>
      <span><i className="seat-key sold" /> Sold</span>
    </div>
  );
}