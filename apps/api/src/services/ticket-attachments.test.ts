import { describe, expect, it } from "vitest";
import type { TicketAttachment } from "@optio/ticket-providers";
import {
  attachmentsSection,
  missingAttachments,
  missingAttachmentsNote,
  withAttachmentsSection,
  withLocalPaths,
} from "./ticket-attachments.js";

const url = (id: string) => `https://uploads.linear.app/org/${id}/${id}`;
const riv: TicketAttachment = {
  sourceUrl: url("riv"),
  label: "cashout (new).riv",
  name: "cashout-new.riv",
  contentType: "application/octet-stream",
  data: Buffer.alloc(14_248),
  sha256: "4603d8e0",
};
const kt: TicketAttachment = {
  sourceUrl: url("kt"),
  label: "CashoutHaptics.kt",
  name: "CashoutHaptics.kt",
  data: Buffer.from("import x"),
  sha256: "3393bfbd",
};
const refused: TicketAttachment = {
  sourceUrl: url("md"),
  label: "README (haptics).md",
  name: "README-haptics.md",
  error: "the server answered HTTP 401",
};

describe("ticket attachments for the agent", () => {
  it("points the ticket's links at the staged copies", () => {
    const text = `Replace it with [cashout (new).riv](${url("riv")}). Spec: [README (haptics).md](${url("md")})`;
    expect(withLocalPaths(text, [riv, refused])).toBe(
      `Replace it with [cashout (new).riv](.optio/ticket-attachments/cashout-new.riv). Spec: [README (haptics).md](${url("md")})`,
    );
  });

  it("maps each staged file from its source to its path, and tells the agent how to use it", () => {
    const section = attachmentsSection([riv, kt], []);
    expect(section).toContain(
      `- \`cashout (new).riv\` (${url("riv")}) → \`.optio/ticket-attachments/cashout-new.riv\` (14,248 bytes, sha256 4603d8e0)`,
    );
    expect(section).toContain("`.optio/ticket-attachments/CashoutHaptics.kt`");
    expect(section).toContain("copy a file the ticket asks for into its place in the repository");
    expect(section).toContain("Never run a downloaded file.");
    expect(section).not.toContain("could not be retrieved");
  });

  it("names every missing file, downloaded or not, and says the agent is blocked on a needed one", () => {
    const missing = missingAttachments(
      [riv, kt, refused],
      [{ name: "CashoutHaptics.kt", reason: "the workspace refused it: disk full" }],
    );
    expect(missing).toEqual([
      {
        name: "CashoutHaptics.kt",
        label: "CashoutHaptics.kt",
        reason: "the workspace refused it: disk full",
      },
      {
        name: "README-haptics.md",
        label: "README (haptics).md",
        reason: "the server answered HTTP 401",
      },
    ]);
    const section = attachmentsSection([riv, kt, refused], missing);
    expect(section).toContain("`.optio/ticket-attachments/cashout-new.riv`");
    expect(section).not.toContain("→ `.optio/ticket-attachments/CashoutHaptics.kt`");
    expect(section).toContain("- `README (haptics).md`: the server answered HTTP 401");
    expect(section).toContain("you are blocked on it: don't substitute another file");
    expect(section).toContain("Don't open a pull request");
  });

  it("goes in the resume prompt on a resumed run, else in the task's prompt", () => {
    expect(withAttachmentsSection("## A", { initial: "Task", run: "" })).toEqual({
      initial: "Task\n\n## A",
      run: "",
    });
    expect(withAttachmentsSection("## A", { initial: "Task", run: "Replies" })).toEqual({
      initial: "Task",
      run: "Replies\n\n## A",
    });
    expect(withAttachmentsSection("", { initial: "Task", run: "" })).toEqual({
      initial: "Task",
      run: "",
    });
    expect(attachmentsSection([], [])).toBe("");
  });

  it("says nothing on the ticket when nothing is missing", () => {
    expect(missingAttachmentsNote(undefined)).toBe("");
    expect(missingAttachmentsNote([])).toBe("");
  });
});
