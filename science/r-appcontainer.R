if (.Platform$OS.type == "windows") {
  # Some AppContainer hosts allow reads of the library but deny long-name
  # expansion across its ancestors. Never grant access to those ancestors.
  local({
    original <- base::normalizePath
    root <- chartr("\\", "/", R.home("library"))
    if (inherits(try(original(root, mustWork=TRUE), silent=TRUE), "try-error")) {
      stopifnot(dir.exists(root))
      # The host staged this immutable tree without links. Only accept literal,
      # existing paths under that tree. Delegate every other case to base R.
      normalize <- function(path, winslash="\\", mustWork=NA) {
        p <- chartr("\\", "/", path)
        if (is.character(path) && !anyNA(path) && winslash %in% c("/", "\\") &&
            all(p == root | startsWith(p, paste0(root, "/"))) &&
            !any(grepl("(^|/)\\.{1,2}(/|$)|//|[. ](/|$)|:", substring(p, nchar(root)+1L))) &&
            all(file.exists(p))) return(chartr("/", winslash, p))
        original(path, winslash, mustWork)
      }
      unlockBinding("normalizePath", baseenv())
      assign("normalizePath", normalize, baseenv())
      lockBinding("normalizePath", baseenv())
    }
  })
}
