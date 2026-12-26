import assert from "node:assert/strict";
import { test } from "node:test";
import { claimIsValid, makeDraw, makeTicket, checkSuggestion, type Ticket } from "../src/engine.ts";

test("10,000 generated tickets are all valid", () => {
  for (let i = 0; i < 10_000; i++) {
    const ticket = makeTicket();
    assert.equal(ticket.length, 3);
    for (const row of ticket) {
      assert.equal(row.length, 9);
      assert.equal(row.filter(Boolean).length, 5);
    }
    const all = ticket.flat().filter(Boolean);
    assert.equal(new Set(all).size, 15);
    for (let column = 0; column < 9; column++) {
      const cells = ticket.map((row) => row[column]!).filter(Boolean);
      assert.ok(cells.length >= 1, "every column has a number");
      assert.deepEqual(cells, [...cells].sort((a, b) => a - b));
      const [low, high] = column === 0 ? [1, 9] : column === 8 ? [80, 90] : [column * 10, column * 10 + 9];
      assert.ok(cells.every((n) => n >= low! && n <= high!));
    }
  }
});

test("a draw holds each number from 1 to 90 once", () => {
  assert.deepEqual(makeDraw().sort((a, b) => a - b), Array.from({ length: 90 }, (_, i) => i + 1));
});

test("the draw is even: each number comes first about equally often", () => {
  const counts = Array<number>(91).fill(0);
  const games = 9_000;
  for (let i = 0; i < games; i++) counts[makeDraw()[0]!]!++;
  const expected = games / 90;
  const chiSquare = counts.slice(1).reduce((sum, n) => sum + (n - expected) ** 2 / expected, 0);
  assert.ok(chiSquare < 145, `chi-square ${chiSquare.toFixed(1)} with 89 degrees of freedom`);
});

const ticket: Ticket = [
  [1, 0, 20, 0, 40, 0, 60, 0, 80],
  [0, 11, 0, 31, 0, 51, 0, 71, 81],
  [2, 12, 22, 0, 0, 52, 0, 72, 0],
];

test("claims are checked against called numbers only", () => {
  assert.equal(claimIsValid(ticket, new Set([1, 20, 40, 60]), "top"), false);
  assert.equal(claimIsValid(ticket, new Set([1, 20, 40, 60, 80]), "top"), true);
  assert.equal(claimIsValid(ticket, new Set([1, 20, 40, 60, 80]), "middle"), false);
  assert.equal(claimIsValid(ticket, new Set([1, 11, 22, 52]), "firstFive"), false);
  assert.equal(claimIsValid(ticket, new Set([1, 11, 22, 52, 71]), "firstFive"), true);
  assert.equal(claimIsValid(ticket, new Set(ticket.flat().filter(Boolean)), "full"), true);
  assert.equal(claimIsValid(ticket, new Set(ticket.flat().filter((n) => n && n !== 81)), "full"), false);
});

test("a suggested number must be something the person said", () => {
  assert.equal(checkSuggestion("Main 1984 mein Bangalore aaya tha", "1984", 1984), 84);
  assert.equal(checkSuggestion("Main 1984 mein Bangalore aaya tha", "1984", 12), 84, "digits beat the model");
  assert.equal(checkSuggestion("मैं १९८४ में आया था", "१९८४", 1984), 84);
  assert.equal(checkSuggestion("ನಾನು ೧೯೮೪ ರಲ್ಲಿ ಬಂದೆ", "೧೯೮೪", 1984), 84);
  assert.equal(checkSuggestion("मैं बाईस साल का था", "बाईस", 22), 22, "number words need the model");
  assert.equal(checkSuggestion("Main 1984 mein aaya tha", "1985", 1985), null, "never said");
  assert.equal(checkSuggestion("We married in 1995", "1995", 1995), null, "95 is not on a ticket");
  assert.equal(checkSuggestion("In 2000 we moved", "2000", 2000), null, "00 is not on a ticket");
  assert.equal(checkSuggestion("House number 142", "142", 42), null);
  assert.equal(checkSuggestion("No number here", "", 7), null);
});
