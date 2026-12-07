import type { SeatStatus } from "./api";

export type SeatDisplay = SeatStatus | "mine";

export interface SeatView {
  seatId: string;
  row: string;
  number: number;
  display: SeatDisplay;
}

const DESCRIBE: Record<SeatDisplay, string> = {
  available: "open, select to hold it",
  held: "someone else is holding it",
  sold: "sold",
  mine: "yours, select to release it",
};

export function SeatMap({
  seats,
  busy,
  flash,
  onSeat,
}: {
  seats: SeatView[];
  busy: Set<string>;
  flash: Set<string>;
  onSeat: (seat: SeatView) => void;
}) {
  const rows = new Map<string, SeatView[]>();
  for (const s of seats) rows.set(s.row, [...(rows.get(s.row) ?? []), s]);

  return (
    <div className="rows" role="group" aria-label="Seats, facing the stage">
      {[...rows]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([row, list]) => {
          const sorted = [...list].sort((a, b) => a.number - b.number);
          const aisleAt = Math.ceil(sorted.length / 2); // a centre aisle, like a real hall
          return (
            <div className="row" key={row}>
              <span className="row-label" aria-hidden="true">{row}</span>
              {sorted.map((s, i) => (
                <span key={s.seatId} className="seat-slot">
                  {i === aisleAt && <span className="aisle" aria-hidden="true" />}
                  <button
                    className={`seat ${s.display}${busy.has(s.seatId) ? " busy" : ""}${flash.has(s.seatId) ? " flash" : ""}`}
                    disabled={s.display === "held" || s.display === "sold"}
                    aria-label={`Row ${s.row}, seat ${s.number}, ${DESCRIBE[s.display]}`}
                    title={`Row ${s.row}, seat ${s.number}`}
                    onClick={() => onSeat(s)}
                  >
                    {s.number}
                  </button>
                </span>
              ))}
              <span className="row-label" aria-hidden="true">{row}</span>
            </div>
          );
        })}
    </div>
  );
}

export function Legend() {
  return (
    <div className="legend">
      <span><i className="key available" /> Open</span>
      <span><i className="key mine" /> Yours</span>
      <span><i className="key held" /> Someone has it</span>
      <span><i className="key sold" /> Sold</span>
    </div>
  );
}