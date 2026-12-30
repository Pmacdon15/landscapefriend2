import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbInvoiceResult } from "@/db/queries/invoices";

const { sesSend } = vi.hoisted(() => ({ sesSend: vi.fn() }));

vi.mock("@aws-sdk/client-ses", () => ({
  SESClient: vi.fn(function SESClient() {
    return { send: sesSend };
  }),
  SendEmailCommand: vi.fn(function SendEmailCommand(input: unknown) {
    return { kind: "SendEmail", input };
  }),
  SendRawEmailCommand: vi.fn(function SendRawEmailCommand(input: unknown) {
    return { kind: "SendRawEmail", input };
  }),
}));

import {
  encodeHeaderText,
  formatSender,
  generateInvoiceEmailHtml,
  sendEmailWithSes,
} from "./email";

function makeInvoice(
  overrides: Partial<DbInvoiceResult> = {},
): DbInvoiceResult {
  return {
    id: "inv_1",
    org_id: "org_test",
    client_id: "client_1",
    invoice_number: "INV-0042",
    status: "draft",
    issue_date: "2026-06-01T12:00:00",
    due_date: "2026-06-30T12:00:00",
    notes: null,
    tax_rate: 5,
    created_at: new Date(),
    updated_at: new Date(),
    sent_at: null,
    paid_at: null,
    client_name: "Jane Doe",
    client_email: "jane@example.com",
    total_amount: 157.5,
    items: [
      {
        id: "i1",
        invoice_id: "inv_1",
        service_type: "grass",
        address_id: "a1",
        description: "Front and back",
        quantity: 2,
        unit_price: 50,
        amount: 100,
        street: "123 Main St",
        city: "Calgary",
      },
      {
        id: "i2",
        invoice_id: "inv_1",
        service_type: "snow",
        address_id: null,
        description: null,
        quantity: 1,
        unit_price: 50,
        amount: 50,
      },
    ],
    ...overrides,
  };
}

describe("generateInvoiceEmailHtml", () => {
  it("shows subtotal, tax and total", () => {
    const html = generateInvoiceEmailHtml(makeInvoice(), "Green Co", null);
    expect(html).toContain("$150.00"); // subtotal
    expect(html).toContain("Tax (5.00%)");
    expect(html).toContain("$7.50"); // tax
    expect(html).toContain("$157.50"); // total
  });

  it("includes invoice details, client and line items", () => {
    const html = generateInvoiceEmailHtml(makeInvoice(), "Green Co", null);
    expect(html).toContain("INV-0042");
    expect(html).toContain("Dear Jane Doe,");
    expect(html).toContain("123 Main St");
    expect(html).toContain("Front and back");
    expect(html).toContain("Jun 1, 2026");
    expect(html).toContain("Jun 30, 2026");
  });

  it("shows N/A for items without an address", () => {
    const html = generateInvoiceEmailHtml(makeInvoice(), "Green Co", null);
    expect(html).toContain("N/A");
  });

  it("uses the org logo when present, otherwise the initial", () => {
    const withLogo = generateInvoiceEmailHtml(
      makeInvoice(),
      "Green Co",
      "https://example.com/logo.png",
    );
    expect(withLogo).toContain('<img src="https://example.com/logo.png"');

    const noLogo = generateInvoiceEmailHtml(makeInvoice(), "green co", null);
    expect(noLogo).not.toContain("<img");
    expect(noLogo).toMatch(/>G<\/div>/);
  });

  it("renders notes only when present", () => {
    expect(
      generateInvoiceEmailHtml(makeInvoice(), "Green Co", null),
    ).not.toContain("Notes:");
    expect(
      generateInvoiceEmailHtml(
        makeInvoice({ notes: "Thanks!" }),
        "Green Co",
        null,
      ),
    ).toContain("Thanks!");
  });

  it("handles a 0% tax rate", () => {
    const html = generateInvoiceEmailHtml(
      makeInvoice({ tax_rate: 0 }),
      "Green Co",
      null,
    );
    expect(html).toContain("Tax (0.00%)");
    expect(html).toContain("$0.00");
  });

  // Regression (#59): user-entered text used to be inserted without escaping.
  it("escapes HTML in client-entered fields", () => {
    const html = generateInvoiceEmailHtml(
      makeInvoice({ client_name: '<script>alert("x")</script>' }),
      "Green Co",
      null,
    );
    expect(html).not.toContain("<script>");
  });

  // Added for #59: the test above would also pass if the text were dropped,
  // so this one checks that each field is still shown, but escaped.
  it("keeps user-entered text visible but escaped in every field", () => {
    const base = makeInvoice();
    const html = generateInvoiceEmailHtml(
      makeInvoice({
        client_name: "Tom & Jerry <b>",
        notes: "Gate code <1234>",
        items: [
          {
            ...base.items[0],
            description: 'Mow "front" & back',
            street: "<i>12 Elm</i>",
            city: "A&B",
          },
        ],
      }),
      'Green & <Co> "Lawn"',
      'https://x.test/logo.png" onerror="alert(1)',
    );

    expect(html).toContain("Dear Tom &amp; Jerry &lt;b&gt;,");
    expect(html).toContain("Gate code &lt;1234&gt;");
    expect(html).toContain("Mow &quot;front&quot; &amp; back");
    expect(html).toContain("&lt;i&gt;12 Elm&lt;/i&gt;");
    expect(html).toContain("A&amp;B");
    expect(html).toContain("Green &amp; &lt;Co&gt; &quot;Lawn&quot;");
    expect(html).not.toContain('" onerror="');
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
  });
});

describe("sendEmailWithSes", () => {
  beforeEach(() => {
    sesSend.mockReset();
    sesSend.mockResolvedValue({});
  });

  const base = {
    senderEmail: "Green Co <no-reply@example.com>",
    recipientEmail: "jane@example.com",
    subject: "Invoice INV-0042",
    htmlBody: "<p>Hello</p>",
  };

  it("sends a simple HTML email when there is no attachment", async () => {
    await sendEmailWithSes(base);
    expect(sesSend).toHaveBeenCalledTimes(1);
    const command = sesSend.mock.calls[0][0];
    expect(command.kind).toBe("SendEmail");
    expect(command.input).toMatchObject({
      Source: base.senderEmail,
      Destination: { ToAddresses: ["jane@example.com"] },
      Message: {
        Subject: { Data: base.subject },
        Body: { Html: { Data: base.htmlBody } },
      },
    });
  });

  it("sends a raw MIME email with the PDF attached", async () => {
    const pdfBase64 = "A".repeat(200);
    await sendEmailWithSes({ ...base, pdfBase64, filename: "INV-0042.pdf" });

    const command = sesSend.mock.calls[0][0];
    expect(command.kind).toBe("SendRawEmail");
    const raw = Buffer.from(command.input.RawMessage.Data).toString("utf8");

    expect(raw).toContain("To: jane@example.com");
    expect(raw).toContain("Subject: Invoice INV-0042");
    expect(raw).toContain('filename="INV-0042.pdf"');
    expect(raw).toContain("Content-Transfer-Encoding: base64");
    expect(raw).toContain(Buffer.from("<p>Hello</p>").toString("base64"));
    // base64 must be wrapped at 76 characters per MIME spec
    expect(raw).toContain(
      `${"A".repeat(76)}\n${"A".repeat(76)}\n${"A".repeat(48)}`,
    );
  });

  // #65: header values come from the org name, invoice number and client
  // name, so a line break must never start a new header.
  const headerLines = (raw: string) =>
    raw.slice(0, raw.indexOf("\n\n")).split("\n");

  it.each([
    ["subject", { subject: "Invoice 1\r\nBcc: attacker@example.com" }],
    ["sender", { senderEmail: "Evil\nBcc: attacker@example.com <a@b.c>" }],
    ["recipient", { recipientEmail: "jane@example.com\r\nBcc: x@y.z" }],
  ])(
    "does not let a line break in the %s add a header",
    async (_field, override) => {
      await sendEmailWithSes({
        ...base,
        ...override,
        pdfBase64: "AAAA",
        filename: "INV-1.pdf",
      });
      const raw = Buffer.from(
        sesSend.mock.calls[0][0].input.RawMessage.Data,
      ).toString("utf8");

      expect(raw).not.toContain("\r");
      expect(headerLines(raw).some((l) => /^bcc:/i.test(l))).toBe(false);
    },
  );

  it("does not let the attachment filename break out of its header", async () => {
    await sendEmailWithSes({
      ...base,
      pdfBase64: "AAAA",
      filename: 'INV-1"\nBcc: x@y.z.pdf',
    });
    const raw = Buffer.from(
      sesSend.mock.calls[0][0].input.RawMessage.Data,
    ).toString("utf8");

    expect(raw.split("\n").some((l) => /^bcc:/i.test(l))).toBe(false);
    expect(raw).not.toContain('filename="INV-1""');
  });

  it("strips line breaks from the simple (non-attachment) email too", async () => {
    await sendEmailWithSes({ ...base, subject: "Invoice 1\r\nBcc: x@y.z" });
    const input = sesSend.mock.calls[0][0].input;
    expect(input.Message.Subject.Data).not.toMatch(/[\r\n]/);
  });

  it("propagates SES failures", async () => {
    sesSend.mockRejectedValueOnce(new Error("rejected"));
    await expect(sendEmailWithSes(base)).rejects.toThrow("rejected");
  });
});

// Security (#81): the attachment body comes from the browser. A predictable
// boundary or raw attachment data would let a crafted payload close the PDF
// part early and add MIME parts of its own.
describe("sendEmailWithSes MIME hardening (#81)", () => {
  const base = {
    senderEmail: "Green Co <no-reply@example.com>",
    recipientEmail: "jane@example.com",
    subject: "Invoice INV-0042",
    htmlBody: "<p>Hello</p>",
    filename: "INV-0042.pdf",
  };
  const rawOf = (call = 0) =>
    Buffer.from(sesSend.mock.calls[call][0].input.RawMessage.Data).toString(
      "utf8",
    );

  beforeEach(() => {
    sesSend.mockReset();
    sesSend.mockResolvedValue({});
  });

  it("uses a different, unpredictable boundary for each message", async () => {
    await sendEmailWithSes({ ...base, pdfBase64: "AAAA" });
    await sendEmailWithSes({ ...base, pdfBase64: "AAAA" });
    const boundary = (raw: string) => raw.match(/boundary="([^"]+)"/)?.[1];
    const [a, b] = [boundary(rawOf(0)), boundary(rawOf(1))];
    expect(a).toMatch(/^NextPart_[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
  });

  it.each([
    ["is not base64", "not base64 at all!"],
    [
      "tries to inject a MIME part",
      "AAAA\n--x\nContent-Type: text/html\n\n<p>hi</p>",
    ],
  ])("rejects attachment data that %s", async (_why, pdfBase64) => {
    await expect(sendEmailWithSes({ ...base, pdfBase64 })).rejects.toThrow();
    expect(sesSend).not.toHaveBeenCalled();
  });
});

// Org names, client names and notes can hold accents, commas and quotes.
// Headers must be MIME-encoded and the HTML part must carry UTF-8 safely,
// or SES rejects the message or the client sees garbled text.
const decodeWords = (value: string) =>
  value.replace(/=\?UTF-8\?B\?([^?]+)\?=\s*/g, (_m, encoded: string) =>
    Buffer.from(encoded, "base64").toString("utf8"),
  );

describe("formatSender", () => {
  it("leaves a plain name as is", () => {
    expect(formatSender("Green Co", "no-reply@example.com")).toBe(
      "Green Co <no-reply@example.com>",
    );
  });

  it("quotes names with commas, dots or quotes", () => {
    expect(formatSender('Smith, Jones & "Co".', "a@example.com")).toBe(
      '"Smith, Jones & \\"Co\\"." <a@example.com>',
    );
  });

  it("MIME-encodes names with accents", () => {
    const sender = formatSender("Pelouse Élite", "a@example.com");
    expect(sender).toMatch(
      /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <a@example\.com>$/,
    );
    expect(decodeWords(sender.replace(" <a@example.com>", ""))).toBe(
      "Pelouse Élite",
    );
  });

  it("never lets a name add a header or a second address", () => {
    const sender = formatSender("Evil <x@y.z>\nBcc: x@y.z", "a@example.com");
    expect(sender).not.toMatch(/[\r\n]/);
    expect(sender).toBe('"Evil <x@y.z> Bcc: x@y.z" <a@example.com>');
  });

  it("falls back to the bare address when the name is empty", () => {
    expect(formatSender("  ", "a@example.com")).toBe("a@example.com");
  });
});

describe("encodeHeaderText", () => {
  it("leaves ASCII text as is", () => {
    expect(encodeHeaderText("Invoice INV-1 from Green Co")).toBe(
      "Invoice INV-1 from Green Co",
    );
  });

  it("encodes long non-ASCII text in words of at most 75 characters", () => {
    const subject =
      `Invoice INV-1 from ${"Jardinería Pérez ".repeat(6)}`.trim();
    const encoded = encodeHeaderText(subject);
    for (const word of encoded.split(" ")) {
      expect(word.length).toBeLessThanOrEqual(75);
    }
    expect(decodeWords(encoded)).toBe(subject);
  });
});

describe("sendEmailWithSes UTF-8 content", () => {
  beforeEach(() => {
    sesSend.mockReset();
    sesSend.mockResolvedValue({});
  });

  const base = {
    senderEmail: formatSender("Pelouse Élite", "no-reply@example.com"),
    recipientEmail: "jane@example.com",
    subject: "Invoice INV-1 from Pelouse Élite",
    htmlBody: "<p>Merci, René — 123 Rue Saint-Hélène</p>",
  };

  it("encodes the subject and HTML of the raw message", async () => {
    await sendEmailWithSes({ ...base, pdfBase64: "AAAA", filename: "a.pdf" });
    const raw = Buffer.from(
      sesSend.mock.calls[0][0].input.RawMessage.Data,
    ).toString("utf8");

    // Every byte of the raw message is plain ASCII.
    expect([...raw].every((char) => char.charCodeAt(0) < 128)).toBe(true);
    const subjectLine = raw.split("\n").find((l) => l.startsWith("Subject: "));
    expect(decodeWords(subjectLine?.slice("Subject: ".length) ?? "")).toBe(
      base.subject,
    );
    const html = raw.split("\n\n")[2].split("\n--")[0].replace(/\n/g, "");
    expect(Buffer.from(html, "base64").toString("utf8")).toBe(base.htmlBody);
  });

  it("marks the simple email as UTF-8", async () => {
    await sendEmailWithSes(base);
    const input = sesSend.mock.calls[0][0].input;
    expect(input.Message.Subject).toEqual({
      Data: base.subject,
      Charset: "UTF-8",
    });
    expect(input.Message.Body.Html).toEqual({
      Data: base.htmlBody,
      Charset: "UTF-8",
    });
  });
});
