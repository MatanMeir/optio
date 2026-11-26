import { describe, expect, it } from "vitest";
import { dispositionName, safeFileName, uniqueFileName } from "./attachments.js";

describe("safeFileName", () => {
  it("keeps a readable name with its extension, safe for a shell and a path", () => {
    expect(safeFileName("cashout (new).riv")).toBe("cashout-new.riv");
    expect(safeFileName("README (haptics).md")).toBe("README-haptics.md");
    expect(safeFileName("CashoutHapticsController.swift")).toBe("CashoutHapticsController.swift");
    expect(safeFileName("résumé final.PDF")).toBe("resume-final.pdf");
    expect(safeFileName("archive.tar.gz")).toBe("archive.tar.gz");
  });

  it("never yields a directory, a hidden file or a traversal", () => {
    expect(safeFileName("../../etc/passwd")).toBe("passwd.bin");
    expect(safeFileName("..\\..\\x.riv")).toBe("x.riv");
    expect(safeFileName(".bashrc")).toBe("bashrc.bin");
    expect(safeFileName("..")).toBe("attachment.bin");
    expect(safeFileName("$(rm -rf ~);`id`.sh")).toBe("rm-rf-id.sh");
  });

  it("takes the extension from the content type when the name has none", () => {
    expect(safeFileName("Design spec", "application/pdf")).toBe("Design-spec.pdf");
    expect(safeFileName("", "text/markdown")).toBe("attachment.md");
    expect(safeFileName("", "application/octet-stream")).toBe("attachment.bin");
  });
});

describe("uniqueFileName", () => {
  it("numbers a name another file already took", () => {
    const taken = new Set<string>();
    expect(["a.png", "a.png", "A.png", "b"].map((n) => uniqueFileName(n, taken))).toEqual([
      "a.png",
      "a-2.png",
      "A-3.png",
      "b",
    ]);
  });
});

describe("dispositionName", () => {
  it("reads the encoded name first, then the quoted or bare one", () => {
    expect(dispositionName(`attachment; filename="cashout (new).riv"`)).toBe("cashout (new).riv");
    expect(dispositionName("attachment; filename=a.riv")).toBe("a.riv");
    expect(
      dispositionName(`attachment; filename="fallback.md"; filename*=UTF-8''r%C3%A9sum%C3%A9.md`),
    ).toBe("résumé.md");
    expect(dispositionName("inline")).toBeUndefined();
    expect(dispositionName(null)).toBeUndefined();
  });
});
