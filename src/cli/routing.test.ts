import { describe, expect, it } from "vitest";
import type { AgreementList } from "../keys/agreement-list.js";
import {
  RecipientResolutionError,
  type RecipientResolverContext,
  resolveRecipient,
} from "./routing.js";

const HOME = "https://univ-a.example";
const HOST_B = "https://univ-b.example";
const HOST_C = "https://univ-c.example";

/**
 * Minimal trust list with three members (home + two hosts). The `jwks`
 * field is mandatory by AgreementList type but its content is irrelevant
 * for routing tests; we set a placeholder.
 */
const dummyJwks = { keys: [] };
const threePartyList: AgreementList = {
  version: 1,
  members: [
    { iss: HOME, name: "University A", gateway_url: "http://a", jwks: dummyJwks },
    { iss: HOST_B, name: "University B", gateway_url: "http://b", jwks: dummyJwks },
    { iss: HOST_C, name: "University C", gateway_url: "http://c", jwks: dummyJwks },
  ],
};

const twoPartyList: AgreementList = {
  version: 1,
  members: [
    { iss: HOME, name: "University A", gateway_url: "http://a", jwks: dummyJwks },
    { iss: HOST_B, name: "University B", gateway_url: "http://b", jwks: dummyJwks },
  ],
};

function ctxFor(
  list: AgreementList,
  selfIss: string,
  opts: Partial<RecipientResolverContext> = {},
): RecipientResolverContext {
  return {
    selfIss,
    agreementList: list,
    toOverride: opts.toOverride,
    defaultRecipient: opts.defaultRecipient,
  };
}

describe("resolveRecipient — happy path", () => {
  it("returns the row's 相手機関 when set and valid", () => {
    const ctx = ctxFor(threePartyList, HOME);
    expect(resolveRecipient(ctx, HOST_B)).toBe(HOST_B);
    expect(resolveRecipient(ctx, HOST_C)).toBe(HOST_C);
  });

  it("falls back to defaultRecipient when row's 相手機関 is missing (single-peer trust list)", () => {
    const ctx = ctxFor(twoPartyList, HOME, { defaultRecipient: HOST_B });
    expect(resolveRecipient(ctx, undefined)).toBe(HOST_B);
    // empty string is treated as missing
    expect(resolveRecipient(ctx, "")).toBe(HOST_B);
  });

  it("--to override wins over both row value and defaultRecipient", () => {
    const ctx = ctxFor(threePartyList, HOME, {
      toOverride: HOST_C,
      defaultRecipient: HOST_B,
    });
    // Even though the row says HOST_B, override forces HOST_C.
    expect(resolveRecipient(ctx, HOST_B)).toBe(HOST_C);
  });
});

describe("resolveRecipient — error cases", () => {
  it("throws no-candidate when nothing is provided (multi-peer, no override, no row, no fallback)", () => {
    const ctx = ctxFor(threePartyList, HOME);
    try {
      resolveRecipient(ctx, undefined);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(RecipientResolutionError);
      expect((err as RecipientResolutionError).kind).toBe("no-candidate");
      expect((err as Error).message).toMatch(/宛先を解決できません/);
    }
  });

  it("throws self-loop when the resolved iss equals selfIss", () => {
    const ctx = ctxFor(threePartyList, HOME);
    try {
      resolveRecipient(ctx, HOME);
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(RecipientResolutionError);
      expect((err as RecipientResolutionError).kind).toBe("self-loop");
      expect((err as Error).message).toMatch(/自機関と同じ/);
    }
  });

  it("self-loop guard catches the case even when reached via defaultRecipient", () => {
    // pathological: caller wrongly sets defaultRecipient to self
    const ctx = ctxFor(twoPartyList, HOME, { defaultRecipient: HOME });
    try {
      resolveRecipient(ctx, undefined);
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as RecipientResolutionError).kind).toBe("self-loop");
    }
  });

  it("self-loop guard catches the case even when reached via toOverride", () => {
    const ctx = ctxFor(threePartyList, HOME, { toOverride: HOME });
    expect(() => resolveRecipient(ctx, HOST_B)).toThrow(/自機関と同じ/);
  });

  it("throws unknown-peer when candidate is not in the agreement list", () => {
    const ctx = ctxFor(threePartyList, HOME);
    try {
      resolveRecipient(ctx, "https://stranger.example");
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(RecipientResolutionError);
      expect((err as RecipientResolutionError).kind).toBe("unknown-peer");
      // error message lists known peers (excluding self)
      const msg = (err as Error).message;
      expect(msg).toMatch(/agreement_list に存在しません/);
      expect(msg).toContain(HOST_B);
      expect(msg).toContain(HOST_C);
      expect(msg).not.toContain(HOME); // self should not be listed
    }
  });

  it("unknown-peer applies to overrides too (typo defense)", () => {
    const ctx = ctxFor(threePartyList, HOME, {
      toOverride: "https://univ-typo.example",
    });
    try {
      resolveRecipient(ctx, HOST_B);
      throw new Error("should have thrown");
    } catch (err) {
      expect((err as RecipientResolutionError).kind).toBe("unknown-peer");
    }
  });
});

describe("resolveRecipient — precedence ordering", () => {
  it("override > row > fallback (all three set, override wins)", () => {
    const ctx = ctxFor(threePartyList, HOME, {
      toOverride: HOST_C,
      defaultRecipient: HOST_B,
    });
    expect(resolveRecipient(ctx, HOST_B)).toBe(HOST_C); // override wins
  });

  it("row > fallback when override absent", () => {
    const ctx = ctxFor(threePartyList, HOME, { defaultRecipient: HOST_B });
    expect(resolveRecipient(ctx, HOST_C)).toBe(HOST_C); // row wins
  });

  it("fallback used only when override and row both absent", () => {
    const ctx = ctxFor(twoPartyList, HOME, { defaultRecipient: HOST_B });
    expect(resolveRecipient(ctx, undefined)).toBe(HOST_B);
  });
});
