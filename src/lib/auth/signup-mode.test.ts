import { describe, expect, it } from "vitest";
import { isInviteOnlyRefusal } from "./signup-mode";

describe("isInviteOnlyRefusal", () => {
  it("matches the error GoTrue returns when a signup trigger raises", () => {
    expect(isInviteOnlyRefusal("Database error saving new user")).toBe(true);
    expect(isInviteOnlyRefusal("database error saving new user")).toBe(true);
  });

  it("ignores other auth errors", () => {
    expect(isInviteOnlyRefusal("User already registered")).toBe(false);
    expect(isInviteOnlyRefusal("Password should be at least 6 characters")).toBe(false);
    expect(isInviteOnlyRefusal("")).toBe(false);
    expect(isInviteOnlyRefusal(null)).toBe(false);
    expect(isInviteOnlyRefusal(undefined)).toBe(false);
  });
});
