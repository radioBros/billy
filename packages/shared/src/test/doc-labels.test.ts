import { describe, it, expect } from "vitest";
import { docLabels, taxIdLabel } from "@billy/shared";

describe("taxIdLabel", () => {
  it("uses the country's own tax-ID name where it is not a VAT number", () => {
    expect(taxIdLabel("AU", docLabels("en"))).toBe("ABN");
    expect(taxIdLabel("au", docLabels("it"))).toBe("ABN");
    expect(taxIdLabel("NZ", docLabels("en"))).toBe("GST No.");
    expect(taxIdLabel("CH", docLabels("de"))).toBe("UID");
  });

  it("falls back to the document language's VAT label", () => {
    expect(taxIdLabel("IT", docLabels("it"))).toBe("P.IVA");
    expect(taxIdLabel("GB", docLabels("en"))).toBe("VAT");
    expect(taxIdLabel(null, docLabels("de"))).toBe("USt-IdNr.");
    expect(taxIdLabel("", docLabels("fr"))).toBe("TVA");
  });
});
