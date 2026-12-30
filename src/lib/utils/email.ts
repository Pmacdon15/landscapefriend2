import { randomUUID } from "node:crypto";
import type { DbInvoiceResult } from "@/db/queries/invoices";
import { decodeBase64Strict } from "@/lib/utils/pdf-attachment";

interface SendEmailParams {
  senderEmail: string;
  recipientEmail: string;
  subject: string;
  htmlBody: string;
  pdfBase64?: string;
  filename?: string;
}

/**
 * Removes line breaks so a value can't start a new email header.
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

// Printable ASCII only: anything else must be MIME-encoded in a header.
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
// RFC 5322 atext plus spaces: a display name that needs no quoting.
const PLAIN_DISPLAY_NAME = /^[A-Za-z0-9 !#$%&'*+\-/=?^_`{|}~]+$/;
// Input bytes per encoded word, so each word stays under 75 characters.
const ENCODED_WORD_BYTES = 45;

/**
 * Encodes text as RFC 2047 encoded words (UTF-8, base64), split so no word
 * runs past the 75 character limit and no character is cut in half.
 */
function encodeWords(value: string): string {
  const words: string[] = [];
  let chunk = "";
  for (const char of value) {
    if (Buffer.byteLength(chunk + char, "utf8") > ENCODED_WORD_BYTES) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk) words.push(chunk);
  return words
    .map((word) => Buffer.from(word, "utf8").toString("base64"))
    .map((encoded) => `=?UTF-8?B?${encoded}?=`)
    .join(" ");
}

/**
 * Makes text safe for an unstructured header such as Subject. Plain ASCII is
 * left as is; accents and other non-ASCII text are MIME-encoded.
 */
export function encodeHeaderText(value: string): string {
  const clean = sanitizeHeaderValue(value);
  return PRINTABLE_ASCII.test(clean) ? clean : encodeWords(clean);
}

/**
 * Builds a "Name <address>" sender. Names with commas, dots, quotes or
 * brackets are quoted, and non-ASCII names are MIME-encoded, so the name can
 * never break the header or be read as a second address.
 */
export function formatSender(name: string, email: string): string {
  const cleanName = sanitizeHeaderValue(name);
  const address = sanitizeHeaderValue(email);
  if (!cleanName) return address;
  if (PLAIN_DISPLAY_NAME.test(cleanName)) return `${cleanName} <${address}>`;
  if (PRINTABLE_ASCII.test(cleanName))
    return `"${cleanName.replace(/(["\\])/g, "\\$1")}" <${address}>`;
  return `${encodeWords(cleanName)} <${address}>`;
}

/**
 * Makes a filename safe for a quoted MIME header parameter.
 */
function sanitizeFilename(value: string): string {
  return sanitizeHeaderValue(value).replace(/["\\]/g, "");
}

/**
 * Sends a rich HTML email using AWS SES, automatically compiling a raw MIME message
 * to attach a PDF document if pdfBase64 and filename are provided.
 */
export async function sendEmailWithSes(params: SendEmailParams): Promise<void> {
  const { htmlBody, pdfBase64 } = params;
  const senderEmail = sanitizeHeaderValue(params.senderEmail);
  const recipientEmail = sanitizeHeaderValue(params.recipientEmail);
  const subject = sanitizeHeaderValue(params.subject);
  const filename = params.filename && sanitizeFilename(params.filename);

  if (pdfBase64 && filename) {
    // The attachment comes from the browser: only canonical base64 may reach
    // the raw message, so it can never contain a boundary line or headers.
    const decoded = decodeBase64Strict(pdfBase64);
    if (!decoded) throw new Error("Attachment is not valid base64.");
    const attachmentBase64 = decoded.toString("base64");

    // Unpredictable boundary; base64 output can't contain "_" or "-", so the
    // boundary can't appear inside the attachment body.
    const boundary = `NextPart_${randomUUID()}`;
    if (htmlBody.includes(boundary))
      throw new Error("MIME boundary collision.");

    // Chunk base64 string every 76 characters to follow MIME specs
    const chunkedBase64 =
      attachmentBase64.match(/.{1,76}/g)?.join("\n") || attachmentBase64;

    // The HTML holds UTF-8 text (accents in names, addresses and notes) and
    // long lines, which "7bit" can't carry, so send it base64-encoded too.
    const htmlBase64 = Buffer.from(htmlBody, "utf8").toString("base64");
    const chunkedHtml = htmlBase64.match(/.{1,76}/g)?.join("\n") || htmlBase64;

    const rawMessage = [
      `From: ${senderEmail}`,
      `To: ${recipientEmail}`,
      `Subject: ${encodeHeaderText(subject)}`,
      "MIME-Version: 1.0",
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      "",
      `--${boundary}`,
      "Content-Type: text/html; charset=UTF-8",
      "Content-Transfer-Encoding: base64",
      "",
      chunkedHtml,
      "",
      `--${boundary}`,
      `Content-Type: application/pdf; name="${filename}"`,
      `Content-Description: ${filename}`,
      `Content-Disposition: attachment; filename="${filename}"; size=${decoded.length}`,
      "Content-Transfer-Encoding: base64",
      "",
      chunkedBase64,
      "",
      `--${boundary}--`,
    ].join("\n");

    const { SESClient, SendRawEmailCommand } = await import(
      "@aws-sdk/client-ses"
    );
    const ses = new SESClient({
      region: process.env.AWS_REGION ?? "us-east-1",
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "",
      },
    });

    await ses.send(
      new SendRawEmailCommand({
        RawMessage: { Data: Buffer.from(rawMessage) },
      }),
    );
  } else {
    const { SESClient, SendEmailCommand } = await import("@aws-sdk/client-ses");
    const ses = new SESClient({
      region: process.env.AWS_REGION ?? "us-east-1",
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? "",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? "",
      },
    });

    const command = new SendEmailCommand({
      Source: senderEmail,
      Destination: {
        ToAddresses: [recipientEmail],
      },
      Message: {
        Subject: {
          Data: subject,
          Charset: "UTF-8",
        },
        Body: {
          Html: {
            Data: htmlBody,
            Charset: "UTF-8",
          },
        },
      },
    });

    await ses.send(command);
  }
}

/**
 * Escapes text so it can be placed safely inside HTML content or a quoted
 * attribute. Use it for every value that comes from users or the database.
 */
export function escapeHtml(value: string | number | null | undefined): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Generates the rich HTML template body for the client invoice email.
 */
export function generateInvoiceEmailHtml(
  invoice: DbInvoiceResult,
  orgName: string,
  orgLogo: string | null,
): string {
  const subtotal = invoice.items.reduce(
    (sum, item) => sum + Number(item.amount),
    0,
  );
  const taxRate = Number(invoice.tax_rate || 0);
  const safeOrgName = escapeHtml(orgName);
  const taxAmount = subtotal * (taxRate / 100);

  const formatCurrency = (val: number) => {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
    }).format(val);
  };

  const formattedSubtotal = formatCurrency(subtotal);
  const formattedTaxAmount = formatCurrency(taxAmount);
  const formattedAmount = formatCurrency(invoice.total_amount);

  // Build Table 1: Service Locations
  const locationsHtmlRows = invoice.items
    .map((item) => {
      const addressText = item.street
        ? `<div style="font-weight: 600; color: #334155;">${escapeHtml(item.street)}</div><div style="font-size: 0.85em; color: #64748b;">${escapeHtml(item.city || "")}</div>`
        : `<span style="color: #94a3b8; font-style: italic; font-size: 0.85em;">N/A</span>`;

      return `
      <tr>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0f172a; text-transform: capitalize; border-right: 1px solid #e2e8f0;">${escapeHtml(item.service_type)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #475569; border-right: 1px solid #e2e8f0;">${addressText}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; color: #64748b;">${escapeHtml(item.description || "-")}</td>
      </tr>
    `;
    })
    .join("");

  // Build Table 2: Pricing Details
  const pricingHtmlRows = invoice.items
    .map((item) => {
      return `
      <tr>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0f172a; text-transform: capitalize; border-right: 1px solid #e2e8f0;">${escapeHtml(item.service_type)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: right; color: #475569; border-right: 1px solid #e2e8f0;">${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(item.unit_price)}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: center; font-weight: 600; color: #334155; border-right: 1px solid #e2e8f0;">${item.quantity}</td>
        <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: right; font-weight: bold; color: #0f172a;">${new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(item.amount)}</td>
      </tr>
    `;
    })
    .join("");

  return `
    <div style="font-family: sans-serif; max-width: 650px; margin: 0 auto; padding: 25px; border: 1px solid #e2e8f0; border-radius: 12px; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
      <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 20px; border-bottom: 2px solid #15803d; padding-bottom: 15px;">
        ${orgLogo ? `<img src="${escapeHtml(orgLogo)}" alt="${safeOrgName}" style="max-height: 50px; max-width: 150px; object-fit: contain;" />` : `<div style="height: 40px; width: 40px; background-color: #15803d; color: white; border-radius: 6px; display: flex; align-items: center; justify-content: center; font-weight: bold; font-size: 20px; margin-right: 10px;">${escapeHtml(orgName.charAt(0).toUpperCase())}</div>`}
        <div>
          <h2 style="color: #0f172a; margin: 0; font-size: 1.4em;">${safeOrgName}</h2>
          <p style="color: #64748b; margin: 2px 0 0 0; font-size: 0.85em;">New Billing Invoice</p>
        </div>
      </div>

      <p style="font-size: 1em; color: #334155;">Dear ${escapeHtml(invoice.client_name)},</p>
      <p style="font-size: 1em; color: #334155;">A new invoice has been generated for your recent landscaping services. Please find the details below and the fully compiled official invoice PDF attached to this email.</p>
      
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0; background-color: #f8fafc; border-radius: 8px; border: 1px solid #f1f5f9;">
        <tr>
          <td style="padding: 10px 12px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">Invoice Number</td>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; text-align: right; font-weight: 600; color: #0f172a;">${escapeHtml(invoice.invoice_number)}</td>
        </tr>
        <tr>
          <td style="padding: 10px 12px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">Issue Date</td>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; text-align: right; color: #334155;">${new Date(invoice.issue_date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</td>
        </tr>
        <tr>
          <td style="padding: 10px 12px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">Due Date</td>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; text-align: right; color: #334155; font-weight: 600;">${new Date(invoice.due_date).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" })}</td>
        </tr>
        <tr>
          <td style="padding: 10px 12px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">Subtotal</td>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; text-align: right; color: #334155;">${formattedSubtotal}</td>
        </tr>
        <tr>
          <td style="padding: 10px 12px; font-weight: bold; color: #475569; border-bottom: 1px solid #e2e8f0;">Tax (${taxRate.toFixed(2)}%)</td>
          <td style="padding: 10px 12px; border-bottom: 1px solid #e2e8f0; text-align: right; color: #334155;">${formattedTaxAmount}</td>
        </tr>
        <tr>
          <td style="padding: 12px; font-weight: bold; color: #0f172a;">Total Amount Due</td>
          <td style="padding: 12px; text-align: right; font-weight: black; color: #15803d; font-size: 1.2em;">${formattedAmount}</td>
        </tr>
      </table>

      <h3 style="color: #0f172a; margin-top: 25px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px; font-size: 1.1em; margin-bottom: 5px;">1. Service Locations</h3>
      <table style="width: 100%; border-collapse: collapse; margin: 10px 0 20px 0; font-size: 0.85em; border: 1px solid #e2e8f0;">
        <thead>
          <tr style="background-color: #f8fafc; border-bottom: 2px solid #e2e8f0; text-align: left; color: #475569; font-weight: bold;">
            <th style="padding: 10px; border-right: 1px solid #e2e8f0;">Service</th>
            <th style="padding: 10px; border-right: 1px solid #e2e8f0;">Property Address</th>
            <th style="padding: 10px;">Description</th>
          </tr>
        </thead>
        <tbody>
          ${locationsHtmlRows}
        </tbody>
      </table>

      <h3 style="color: #0f172a; margin-top: 20px; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px; font-size: 1.1em; margin-bottom: 5px;">2. Pricing Details</h3>
      <table style="width: 100%; border-collapse: collapse; margin: 10px 0 20px 0; font-size: 0.85em; border: 1px solid #e2e8f0;">
        <thead>
          <tr style="background-color: #f8fafc; border-bottom: 2px solid #e2e8f0; text-align: left; color: #475569; font-weight: bold;">
            <th style="padding: 10px; border-right: 1px solid #e2e8f0;">Service</th>
            <th style="padding: 10px; text-align: right; border-right: 1px solid #e2e8f0;">Price</th>
            <th style="padding: 10px; text-align: center; border-right: 1px solid #e2e8f0;">Qty</th>
            <th style="padding: 10px; text-align: right;">Total</th>
          </tr>
        </thead>
        <tbody>
          ${pricingHtmlRows}
        </tbody>
      </table>
      
      <p style="font-size: 0.95em; color: #334155; margin-top: 20px;">Please view or download the attached official invoice PDF version to complete your payment.</p>
      ${invoice.notes ? `<div style="background-color: #f8fafc; border-left: 4px solid #64748b; padding: 12px; margin: 20px 0; border-radius: 0 6px 6px 0;"><strong>Notes:</strong> ${escapeHtml(invoice.notes)}</div>` : ""}
      
      <p style="margin-top: 35px; font-size: 0.9em; color: #64748b; border-top: 1px solid #e2e8f0; padding-top: 15px;">
        Thank you for choosing ${safeOrgName}!<br/>
        If you have any questions, please contact us.
      </p>
    </div>
  `;
}
