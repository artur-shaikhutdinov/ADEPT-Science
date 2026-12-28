import fs from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { dataError, importError } from "../apps/web/src/lib/dataError.ts";
import { errorText, ErrorInWords } from "../apps/web/src/lib/errorText.ts";
import { localizeCheckCriterion, localizeCheckName } from "../apps/web/src/lib/localizeCheck.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import type { FailureCode } from "../packages/contracts/src/failures.ts";

const say = (locale: "en" | "ru") => {
  const texts = JSON.parse(fs.readFileSync(`apps/web/src/i18n/${locale}.json`, "utf8")) as Record<string, string>;
  return (key: string, vars?: Record<string, string | number>) => {
    let text = texts[key] ?? assert.fail(key);
    if (vars) {
      for (const [k, v] of Object.entries(vars)) text = text.replaceAll(`{${k}}`, String(v));
    }
    return text;
  };
};
const refusal = (code: string, message: string, details?: unknown) =>
  new ClientRpcError({ version: 1, code: code as FailureCode, message, details });

test("a failure of the host is in the language of the window, with its code and message (#206)", () => {
  const conflict = refusal("REVIEW_CONFLICT", "Document changed");
  assert.match(errorText(say("en"), conflict), /^Something has changed .* \(REVIEW_CONFLICT · Document changed\)$/);
  assert.match(
    errorText(say("ru"), conflict),
    /^За это время что-то изменилось.* \(REVIEW_CONFLICT · Document changed\)$/,
  );
});

test("what the window does not know is shown as it is", () => {
  const t = say("ru");
  assert.equal(errorText(t, refusal("SERVICE_ERROR", "spawn failed")), "spawn failed");
  assert.equal(errorText(t, refusal("FROM_A_NEWER_HOST", "New words")), "New words");
  assert.equal(errorText(t, Error("disk full")), "disk full");
  assert.equal(errorText(t, "text"), "text");
  assert.equal(errorText(t, new ErrorInWords(refusal("REVIEW_CONFLICT", "Уже сказано").failure)), "Уже сказано");
});

test("a file that is not imported says so, and which row is wrong", () => {
  const t = say("ru");
  const row = refusal("INVALID_REQUEST", "Row 3, x: expected number");
  assert.match(importError(t, row), /^Файл не импортирован\..* \(INVALID_REQUEST · Row 3, x: expected number\)$/);
  assert.match(dataError(t, row), /^Хост не принял этот запрос\. \(INVALID_REQUEST · /);
  const structuredCell = refusal("INVALID_REQUEST", "Row 3, x: expected number", {
    importProblem: "invalid_cell",
    row: 3,
    column: "x",
    expectedType: "number",
  });
  assert.equal(
    importError(t, structuredCell),
    "Строка 3, столбец x: значение не соответствует ожидаемому типу number.",
  );
  assert.equal(
    importError(say("en"), refusal("INVALID_REQUEST", "Empty table", { importProblem: "empty_table" })),
    "The table has no data rows to import.",
  );
  assert.equal(
    importError(t, refusal("INVALID_REQUEST", "Empty table", { importProblem: "empty_table" })),
    "В таблице нет строк с данными для импорта.",
  );
  const other = refusal("INVALID_REQUEST", "Other file", { fileProblem: "contents", file: "a.csv" });
  assert.equal(importError(t, other), t("data.relinkOtherFile"));
  assert.match(importError(t, refusal("CORRUPT_STORE", "Digest mismatch")), /CORRUPT_STORE · Digest mismatch/);
});

test("built-in check names and criteria are localized while custom checks stay verbatim (#208)", () => {
  const ru = say("ru") as Parameters<typeof localizeCheckName>[0];
  assert.equal(localizeCheckName(ru, "CAS residual"), "Невязка CAS");
  assert.equal(localizeCheckName(ru, "Pint SI units"), "Единицы СИ (Pint)");
  assert.equal(localizeCheckName(ru, "Custom solver check"), "Custom solver check");
  assert.equal(
    localizeCheckCriterion(ru, "maximum absolute error <= 0.001 m"),
    "максимальная абсолютная ошибка <= 0.001 m",
  );
  assert.equal(localizeCheckCriterion(ru, "m*x'' + k*x = 0"), "m*x'' + k*x = 0");
});
