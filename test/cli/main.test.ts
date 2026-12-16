/*
 * Tests for helpers in the CLI entry point
 *
 * @file test/cli/main.test.ts
 */

import { isRootUser } from "../../lib/cli/main.ts"
import { assertEquals } from "@std/assert"
import { test } from "@cross/test"

test("isRootUser matches the current uid, and is false where no uid is reported", () => {
  assertEquals(isRootUser(), Deno.uid() === 0)
})
