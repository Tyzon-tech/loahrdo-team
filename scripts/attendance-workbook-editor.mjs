import JSZip from "jszip";

const CELL_REF = /^([A-Z]{1,3})([1-9]\d{0,6})$/;
const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;

function decodeXml(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (entity, code) => {
    if (code[0] !== "#") {
      return {
        amp: "&",
        lt: "<",
        gt: ">",
        quot: '"',
        apos: "'",
      }[code.toLowerCase()];
    }
    const number =
      code[1].toLowerCase() === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    if (!Number.isInteger(number) || number < 0 || number > 0x10ffff) {
      throw new Error("Invalid XML character reference.");
    }
    return String.fromCodePoint(number);
  });
}

function escapeXml(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function attributes(tag) {
  const result = {};
  for (const match of tag.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    result[match[1]] = decodeXml(match[2] ?? match[3] ?? "");
  }
  return result;
}

function locateElement(xml, tagName, start = 0, end = xml.length) {
  const openingPattern = new RegExp(`<${tagName}(?=[\\s/>])`, "g");
  openingPattern.lastIndex = start;
  const opening = openingPattern.exec(xml);
  if (!opening || opening.index >= end) return null;

  const openEnd = xml.indexOf(">", opening.index);
  if (openEnd < 0 || openEnd >= end) throw new Error(`Invalid ${tagName} XML element.`);
  const openTag = xml.slice(opening.index, openEnd + 1);
  if (/\/\s*>$/.test(openTag)) {
    return { start: opening.index, openEnd: openEnd + 1, end: openEnd + 1, openTag, inner: "" };
  }
  const closeStart = xml.indexOf(`</${tagName}>`, openEnd + 1);
  if (closeStart < 0 || closeStart >= end) throw new Error(`Unclosed ${tagName} XML element.`);
  const elementEnd = closeStart + tagName.length + 3;
  return {
    start: opening.index,
    openEnd: openEnd + 1,
    end: elementEnd,
    openTag,
    inner: xml.slice(openEnd + 1, closeStart),
  };
}

function parseCellReference(reference) {
  const match = CELL_REF.exec(reference);
  if (!match) throw new Error(`Invalid spreadsheet cell reference: ${reference}`);
  let column = 0;
  for (const character of match[1]) {
    column = column * 26 + character.charCodeAt(0) - 64;
  }
  const row = Number(match[2]);
  if (column > MAX_COLUMNS || row > MAX_ROWS) {
    throw new Error(`Spreadsheet cell reference is outside Excel limits: ${reference}`);
  }
  return { column, row };
}

function elementText(tag) {
  return tag.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function updateTypeAttribute(openTag, type) {
  const withoutType = openTag.replace(/\s+t=(?:"[^"]*"|'[^']*')/g, "");
  const updated = type
    ? withoutType.replace(/\/?>$/, (close) => ` t="${type}"${close}`)
    : withoutType;
  return updated.replace(/\/\s*>$/, ">");
}

function removeValueElements(inner) {
  let result = "";
  let cursor = 0;
  const openingPattern = /<(f|v|is)(?=[\s/>])[^>]*>/g;
  for (const match of inner.matchAll(openingPattern)) {
    const openTag = match[0];
    const start = match.index;
    if (start < cursor) continue;
    result += inner.slice(cursor, start);
    if (/\/\s*>$/.test(openTag)) {
      cursor = start + openTag.length;
      continue;
    }
    const closeTag = `</${match[1]}>`;
    const closeStart = inner.indexOf(closeTag, start + openTag.length);
    if (closeStart < 0) throw new Error(`Unclosed ${match[1]} cell value element.`);
    cursor = closeStart + closeTag.length;
  }
  return result + inner.slice(cursor);
}

function valuePayload(change) {
  const formula = change.formula;
  const value = change.value;
  if (formula !== null && formula !== undefined) {
    if (typeof formula !== "string" || formula.length > 8192) {
      throw new Error("Workbook formulas must be text no longer than 8192 characters.");
    }
    const normalized = formula.startsWith("=") ? formula.slice(1) : formula;
    if (!normalized.trim()) throw new Error("Workbook formula cannot be empty.");
    let type = "";
    let cached = "";
    if (typeof value === "string") {
      type = value.startsWith("#") ? "e" : "str";
      cached = `<v>${elementText(value)}</v>`;
    } else if (typeof value === "boolean") {
      type = "b";
      cached = `<v>${value ? "1" : "0"}</v>`;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      cached = `<v>${String(value)}</v>`;
    } else if (value !== null && value !== undefined) {
      throw new Error("Unsupported cached formula result.");
    }
    return { type, content: `<f>${elementText(normalized)}</f>${cached}` };
  }

  if (value === null || value === undefined) return { type: "", content: "" };
  if (typeof value === "string") {
    if (value.length > 32_767)
      throw new Error("Workbook cell text exceeds Excel's 32,767 character limit.");
    const preserve = /^\s|\s$/.test(value) ? ' xml:space="preserve"' : "";
    return { type: "inlineStr", content: `<is><t${preserve}>${elementText(value)}</t></is>` };
  }
  if (typeof value === "boolean") return { type: "b", content: `<v>${value ? "1" : "0"}</v>` };
  if (typeof value === "number" && Number.isFinite(value)) {
    return { type: "", content: `<v>${String(value)}</v>` };
  }
  throw new Error("Unsupported workbook cell value.");
}

function renderCell(openTag, inner, change) {
  const payload = valuePayload(change);
  const updatedOpenTag = updateTypeAttribute(openTag, payload.type);
  const retained = removeValueElements(inner);
  const content = `${payload.content}${retained}`;
  if (!content) return updatedOpenTag.replace(/>$/, "/>");
  return `${updatedOpenTag}${content}</c>`;
}

function updateAttribute(openTag, name, value) {
  const attributePattern = new RegExp(`(\\s+${name}=)(?:"[^"]*"|'[^']*')`);
  const existing = attributePattern.exec(openTag);
  if (value === null) return openTag.replace(attributePattern, "");
  if (existing) return openTag.replace(attributePattern, `$1"${value}"`);
  return openTag.replace(/\/\s*>$/, ` ${name}="${value}"/>`);
}

function patchMonthVisibility(xml, month) {
  const colsElement = locateElement(xml, "cols");
  if (!colsElement || /\/\s*>$/.test(colsElement.openTag)) {
    throw new Error("STAFF worksheet is missing its original column visibility metadata.");
  }
  const colsXml = xml.slice(colsElement.openEnd, colsElement.end - "</cols>".length);
  const visibleFirst = 2 + (month - 1) * 31;
  const visibleLast = visibleFirst + 30;
  const covered = new Set();
  const parts = [];
  let cursor = 0;
  const columnPattern = /<col(?=[\s/>])[^>]*\/\s*>/g;
  for (const match of colsXml.matchAll(columnPattern)) {
    const openTag = match[0];
    const attrs = attributes(openTag);
    const minimum = Number(attrs.min);
    const maximum = Number(attrs.max);
    if (
      !Number.isInteger(minimum) ||
      !Number.isInteger(maximum) ||
      minimum < 1 ||
      maximum < minimum
    ) {
      throw new Error("STAFF worksheet contains invalid column metadata.");
    }
    parts.push(colsXml.slice(cursor, match.index));
    if (maximum < 2 || minimum > 373) {
      parts.push(openTag);
    } else {
      const start = Math.max(minimum, 2);
      const end = Math.min(maximum, 373);
      for (let column = start; column <= end; column += 1) {
        if (covered.has(column))
          throw new Error("STAFF worksheet has overlapping date-column metadata.");
        covered.add(column);
      }
      const boundaries = [
        ...new Set([minimum, maximum + 1, start, end + 1, visibleFirst, visibleLast + 1]),
      ]
        .filter((boundary) => boundary >= minimum && boundary <= maximum + 1)
        .sort((left, right) => left - right);
      for (let index = 0; index < boundaries.length - 1; index += 1) {
        const segmentStart = boundaries[index];
        const segmentEnd = boundaries[index + 1] - 1;
        if (segmentStart > segmentEnd) continue;
        const insideDateGrid = segmentStart <= 373 && segmentEnd >= 2;
        const visible = insideDateGrid && segmentStart >= visibleFirst && segmentEnd <= visibleLast;
        let segment = updateAttribute(openTag, "min", String(segmentStart));
        segment = updateAttribute(segment, "max", String(segmentEnd));
        segment = updateAttribute(segment, "hidden", insideDateGrid && !visible ? "1" : null);
        parts.push(segment);
      }
    }
    cursor = match.index + openTag.length;
  }
  parts.push(colsXml.slice(cursor));
  if (covered.size !== 372) {
    throw new Error(
      "STAFF worksheet date columns are not fully represented in its original metadata.",
    );
  }
  const updatedCols = parts.join("");
  return `${xml.slice(0, colsElement.openEnd)}${updatedCols}${xml.slice(colsElement.end - "</cols>".length)}`;
}

function findCell(xml, row, reference) {
  const cells = /<c(?=[\s/>])[^>]*(?:\/\s*>|>[\s\S]*?<\/c>)/g;
  for (const match of xml.matchAll(cells)) {
    if (attributes(match[0].slice(0, match[0].indexOf(">") + 1)).r === reference) {
      const start = match.index;
      const end = start + match[0].length;
      const openEnd = match[0].indexOf(">") + 1;
      return {
        start,
        end,
        openTag: match[0].slice(0, openEnd),
        inner: /\/\s*>$/.test(match[0]) ? "" : match[0].slice(openEnd, -4),
      };
    }
  }
  return null;
}

function patchRow(xml, change) {
  const { column, row: rowNumber } = parseCellReference(change.reference);
  const rowPattern = /<row(?=[\s/>])[^>]*>/g;
  let target = null;
  for (const match of xml.matchAll(rowPattern)) {
    const openTag = match[0];
    const rowNumberInXml = Number(attributes(openTag).r);
    if (rowNumberInXml === rowNumber) {
      target = locateElement(xml, "row", match.index);
      break;
    }
    if (rowNumberInXml > rowNumber) {
      const newRow = `<row r="${rowNumber}">${renderCell(`<c r="${change.reference}">`, "", change)}</row>`;
      return `${xml.slice(0, match.index)}${newRow}${xml.slice(match.index)}`;
    }
  }
  if (!target) {
    const closing = xml.lastIndexOf("</sheetData>");
    if (closing < 0) throw new Error("Worksheet is missing its sheetData element.");
    const newRow = `<row r="${rowNumber}">${renderCell(`<c r="${change.reference}">`, "", change)}</row>`;
    return `${xml.slice(0, closing)}${newRow}${xml.slice(closing)}`;
  }

  const rowXml = xml.slice(target.start, target.end);
  if (/\/\s*>$/.test(target.openTag)) {
    const newCell = renderCell(`<c r="${change.reference}">`, "", change);
    const populatedRow = `${target.openTag.replace(/\/\s*>$/, ">")}${newCell}</row>`;
    return `${xml.slice(0, target.start)}${populatedRow}${xml.slice(target.end)}`;
  }
  const existing = findCell(rowXml, rowNumber, change.reference);
  if (existing) {
    const updated = renderCell(existing.openTag, existing.inner, change);
    return `${xml.slice(0, target.start)}${rowXml.slice(0, existing.start)}${updated}${rowXml.slice(existing.end)}${xml.slice(target.end)}`;
  }

  const cellPattern = /<c(?=[\s/>])[^>]*>/g;
  let insertion = rowXml.lastIndexOf("</row>");
  for (const match of rowXml.matchAll(cellPattern)) {
    const nextReference = attributes(match[0]).r;
    if (nextReference && parseCellReference(nextReference).column > column) {
      insertion = match.index;
      break;
    }
  }
  const newCell = renderCell(`<c r="${change.reference}">`, "", change);
  const updatedRow = `${rowXml.slice(0, insertion)}${newCell}${rowXml.slice(insertion)}`;
  return `${xml.slice(0, target.start)}${updatedRow}${xml.slice(target.end)}`;
}

function worksheetPart(workbookXml, relationshipsXml, sheetName) {
  const sheetsElement = locateElement(workbookXml, "sheets");
  if (!sheetsElement) throw new Error("Workbook is missing its sheets list.");
  const sheetsXml = workbookXml.slice(
    sheetsElement.openEnd,
    sheetsElement.end - "</sheets>".length,
  );
  let relationshipId;
  for (const match of sheetsXml.matchAll(/<sheet(?=[\s/>])[^>]*\/?>/g)) {
    const attrs = attributes(match[0]);
    if (attrs.name === sheetName) {
      relationshipId = attrs["r:id"];
      break;
    }
  }
  if (!relationshipId) throw new Error(`Workbook worksheet not found: ${sheetName}`);

  for (const match of relationshipsXml.matchAll(/<Relationship(?=[\s/>])[^>]*\/?>/g)) {
    const attrs = attributes(match[0]);
    if (attrs.Id !== relationshipId) continue;
    if (!attrs.Type?.endsWith("/worksheet") || attrs.TargetMode === "External") {
      throw new Error(`Invalid worksheet relationship for ${sheetName}.`);
    }
    const target = attrs.Target.startsWith("/") ? attrs.Target.slice(1) : `xl/${attrs.Target}`;
    const normalized = target
      .split("/")
      .reduce((parts, part) => {
        if (part === "..") parts.pop();
        else if (part !== "." && part) parts.push(part);
        return parts;
      }, [])
      .join("/");
    if (!/^xl\/worksheets\/[^/]+\.xml$/.test(normalized)) {
      throw new Error(`Unexpected worksheet package path for ${sheetName}.`);
    }
    return normalized;
  }
  throw new Error(`Worksheet relationship not found for ${sheetName}.`);
}

export async function patchWorkbookCells(sourceBytes, changes) {
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > 500) {
    throw new Error("A workbook save must include between 1 and 500 cell changes.");
  }
  const zip = await JSZip.loadAsync(sourceBytes, { checkCRC32: true });
  const workbookXml = await zip.file("xl/workbook.xml")?.async("string");
  const relationshipsXml = await zip.file("xl/_rels/workbook.xml.rels")?.async("string");
  if (!workbookXml || !relationshipsXml) throw new Error("XLSM workbook metadata is incomplete.");

  const byPart = new Map();
  for (const change of changes) {
    if (!change || typeof change.sheetName !== "string" || typeof change.reference !== "string") {
      throw new Error("Invalid workbook cell change.");
    }
    parseCellReference(change.reference);
    if (
      change.sheetName === "STAFF" &&
      change.reference === "A3" &&
      (change.formula ||
        typeof change.value !== "number" ||
        !Number.isInteger(change.value) ||
        change.value < 1 ||
        change.value > 12)
    ) {
      throw new Error("STAFF!A3 must remain an integer month control from 1 through 12.");
    }
    const part = worksheetPart(workbookXml, relationshipsXml, change.sheetName);
    const existing = byPart.get(part) ?? (await zip.file(part)?.async("string"));
    if (existing === null || existing === undefined) {
      throw new Error(`Workbook worksheet data is missing: ${change.sheetName}`);
    }
    let updated = patchRow(existing, change);
    if (change.sheetName === "STAFF" && change.reference === "A3") {
      updated = patchMonthVisibility(updated, change.value);
    }
    byPart.set(part, updated);
  }
  for (const [part, xml] of byPart) zip.file(part, xml);
  return zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
}
