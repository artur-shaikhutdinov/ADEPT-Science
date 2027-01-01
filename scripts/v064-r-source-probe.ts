// Fixed pure-R source package. Installation lives entirely inside the sandbox and is discarded.
import assert from "node:assert/strict";
import { nativeProfile, runNativeCells } from "../packages/execution/src/native-cells.ts";
const host = process.env.ADEPT_TEST_NATIVE_KERNELS;
assert.ok(host);
const { source, profile, program } = await nativeProfile(host, "r");
const cells = [
  String.raw`
src <- file.path(tempdir(),"adeptprobe")
lib <- file.path(tempdir(),"isolated-library")
dir.create(file.path(src,"R"),recursive=TRUE)
dir.create(lib)
writeLines(c("Package: adeptprobe","Type: Package","Title: ADEPT Probe","Version: 0.0.1",
"Author: ADEPT Science","Maintainer: ADEPT Science <probe@example.invalid>",
"Description: Isolated reference calculation.","License: MIT"), file.path(src,"DESCRIPTION"))
writeLines("export(period)",file.path(src,"NAMESPACE"))
writeLines("period <- function(k) 2*pi/sqrt(k)",file.path(src,"R","period.R"))
cmd <- if (.Platform$OS.type=="windows") file.path(R.home("bin"),"Rcmd.exe") else file.path(R.home("bin"),"R")
args <- c(if (.Platform$OS.type!="windows") "CMD","INSTALL","--no-byte-compile","--no-multiarch",shQuote(paste0("--library=",lib)),shQuote(src))
log <- system2(cmd,args,stdout=TRUE,stderr=TRUE)
if (!is.null(attr(log,"status"))) stop(paste(log,collapse="\n"))
library(adeptprobe,lib.loc=lib)
`,
  "stopifnot(abs(period(9)-2*pi/3)<1e-12); period(9)",
];
const result = await runNativeCells(host, "r", source, profile, program, cells);
for (const row of result.rows)
  assert.equal(row.status, "ok", JSON.stringify(row.outputs).replaceAll(host, "<host>").slice(-2400));
assert.equal(result.rows.length, 2);
console.log(result.sandbox, profile.version, result.rows[1].outputs);
