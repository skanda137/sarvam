// Counts games so the results on the README are real. Holds no names, words or recordings.

import { DurableObject } from "cloudflare:workers";

export type GameRow = {
  id: string;
  test: boolean;
  players: number;
  languages: number;
  calls: number;
  storiesPlayed: number;
  storiesAnswered: number;
  numbersSuggested: number;
  numbersAccepted: number;
  minutes: number;
  finished: boolean;
  round: number;
};

export class Ledger extends DurableObject {
  private sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql.exec("CREATE TABLE IF NOT EXISTS games (id TEXT PRIMARY KEY, test INTEGER NOT NULL, row TEXT NOT NULL)");
  }

  record(row: GameRow): void {
    this.sql.exec(
      "INSERT INTO games (id, test, row) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET row = excluded.row",
      row.id,
      row.test ? 1 : 0,
      JSON.stringify(row),
    );
  }

  totals() {
    const rows = this.sql
      .exec<{ row: string }>("SELECT row FROM games WHERE test = 0")
      .toArray()
      .map((r) => JSON.parse(r.row) as GameRow);
    const sum = (pick: (row: GameRow) => number) => rows.reduce((total, row) => total + pick(row), 0);
    return {
      gamesStarted: rows.length,
      gamesFinished: rows.filter((r) => r.finished).length,
      secondRounds: rows.filter((r) => r.round > 1).length,
      players: sum((r) => r.players),
      storiesPlayed: sum((r) => r.storiesPlayed),
      storiesAnswered: sum((r) => r.storiesAnswered),
      numbersSuggested: sum((r) => r.numbersSuggested),
      numbersAccepted: sum((r) => r.numbersAccepted),
      minutes: Math.round(sum((r) => r.minutes)),
    };
  }
}
