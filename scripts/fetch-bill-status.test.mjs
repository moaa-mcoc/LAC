// scripts/fetch-bill-status.test.mjs
//
// Local verification for LegiScan session selection and bill-number lookup.
// Run: node --test scripts/fetch-bill-status.test.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  selectSession,
  resolveSessionOptions,
  normalizeBillNumber,
  buildBillIdMapFromMasterList,
} from "./fetch-bill-status.mjs";

const SESSION_2027 = {
  session_id: 2303,
  state_id: 22,
  year_start: 2027,
  year_end: 2028,
  prefile: 1,
  sine_die: 0,
  prior: 0,
  special: 0,
  session_tag: "Regular Session",
  session_title: "2027-2028 Regular Session",
  session_name: "104th Legislature",
};

const SESSION_2025 = {
  session_id: 2183,
  state_id: 22,
  year_start: 2025,
  year_end: 2026,
  prefile: 0,
  sine_die: 0,
  prior: 0,
  special: 0,
  session_tag: "Regular Session",
  session_title: "2025-2026 Regular Session",
  session_name: "103rd Legislature",
};

const SESSION_2023 = {
  session_id: 2001,
  state_id: 22,
  year_start: 2023,
  year_end: 2024,
  prefile: 0,
  sine_die: 1,
  prior: 1,
  special: 0,
  session_tag: "Regular Session",
  session_title: "2023-2024 Regular Session",
  session_name: "102nd Legislature",
};

const SPECIAL_2026 = {
  session_id: 2299,
  state_id: 22,
  year_start: 2026,
  year_end: 2026,
  prefile: 0,
  sine_die: 0,
  prior: 0,
  special: 1,
  session_tag: "Special Session",
  session_name: "2026 Special Session",
};

// LegiScan getSessionList returns sessions newest-first.
const NEWEST_FIRST = [SESSION_2027, SPECIAL_2026, SESSION_2025, SESSION_2023];
const OLDEST_FIRST = [...NEWEST_FIRST].reverse();

describe("selectSession", () => {
  it("selects Michigan 2025-2026 in Dec 2026 even when 2027-2028 is listed first", () => {
    const selected = selectSession(NEWEST_FIRST, { currentYear: 2026 });
    assert.equal(selected.session_id, 2183);
    assert.equal(selected.session_name, "103rd Legislature");
  });

  it("does not depend on session list order", () => {
    const selected = selectSession(OLDEST_FIRST, { currentYear: 2026 });
    assert.equal(selected.session_id, 2183);
  });

  it("selects 2027-2028 once the calendar year is 2027 and no pin is set", () => {
    const selected = selectSession(NEWEST_FIRST, { currentYear: 2027 });
    assert.equal(selected.session_id, 2303);
  });

  it("keeps 2025-2026 closeout when years are pinned after the new session starts", () => {
    const selected = selectSession(NEWEST_FIRST, {
      currentYear: 2027,
      yearStart: 2025,
      yearEnd: 2026,
    });
    assert.equal(selected.session_id, 2183);
  });

  it("honors an explicit session_id pin", () => {
    const selected = selectSession(NEWEST_FIRST, { sessionId: 2183, currentYear: 2027 });
    assert.equal(selected.session_id, 2183);
  });

  it("skips a special session that overlaps the current year", () => {
    const selected = selectSession(NEWEST_FIRST, { currentYear: 2026 });
    assert.equal(selected.special, 0);
    assert.equal(selected.session_tag, "Regular Session");
  });

  it("falls back to the most recent started regular session when none contain the year", () => {
    const selected = selectSession([SESSION_2027, SESSION_2023], { currentYear: 2026 });
    assert.equal(selected.session_id, 2001);
  });

  it("throws when a pinned session_id is missing", () => {
    assert.throws(
      () => selectSession(NEWEST_FIRST, { sessionId: 9999 }),
      /session_id 9999 was not found/
    );
  });

  it("throws when pinned years match no session", () => {
    assert.throws(
      () => selectSession(NEWEST_FIRST, { yearStart: 2019, yearEnd: 2020 }),
      /No LegiScan session matched pinned years/
    );
  });

  it("accepts string year fields from the API", () => {
    const selected = selectSession(
      [
        { ...SESSION_2027, year_start: "2027", year_end: "2028", session_id: "2303" },
        { ...SESSION_2025, year_start: "2025", year_end: "2026", session_id: "2183" },
      ],
      { currentYear: 2026 }
    );
    assert.equal(Number(selected.session_id), 2183);
  });
});

describe("resolveSessionOptions", () => {
  it("prefers env pins over lac-config.json", () => {
    const options = resolveSessionOptions({
      env: {
        LEGISCAN_SESSION_YEAR_START: "2027",
        LEGISCAN_SESSION_YEAR_END: "2028",
      },
      config: {
        legiscan: { session_year_start: 2025, session_year_end: 2026 },
      },
    });
    assert.equal(options.yearStart, "2027");
    assert.equal(options.yearEnd, "2028");
  });

  it("reads the optional legiscan block from config", () => {
    const options = resolveSessionOptions({
      env: {},
      config: {
        legiscan: { session_year_start: 2025, session_year_end: 2026 },
      },
    });
    assert.equal(options.yearStart, 2025);
    assert.equal(options.yearEnd, 2026);
  });
});

describe("bill number lookup", () => {
  it("normalizes spaces, hyphens, and case", () => {
    assert.equal(normalizeBillNumber("HB 5262"), "HB5262");
    assert.equal(normalizeBillNumber("hb-5262"), "HB5262");
    assert.equal(normalizeBillNumber("SB1213"), "SB1213");
  });

  it("resolves tracked bills from a getMasterListRaw-style payload", () => {
    const masterList = {
      session: { session_id: 2183 },
      0: { bill_id: 2052306, number: "HB5262" },
      1: { bill_id: 2052266, number: "HB 5280" },
      2: { bill_id: 2160229, number: "SB1213" },
    };
    const map = buildBillIdMapFromMasterList(masterList, ["HB5262", "HB5280", "SB1213", "HB9999"]);
    assert.equal(map.HB5262, 2052306);
    assert.equal(map.HB5280, 2052266);
    assert.equal(map.SB1213, 2160229);
    assert.equal(map.HB9999, null);
  });
});
