if (.Platform$OS.type == "windows") {
  # Some AppContainer hosts allow reads of the library but deny long-name
  # expansion across its ancestors. Never grant access to those ancestors.
  local({
    original <- base::normalizePath
    root <- chartr("\\", "/", R.home("library"))
    if (inherits(try(original(root, mustWork=TRUE), silent=TRUE), "try-error")) {
      stopifnot(dir.exists(root))
      # R CMD INSTALL changes its working directory to the source package. Its
      # relative DESCRIPTION and the temporary library live under the job's tmp.
      input <- chartr("\\", "/", Sys.getenv("ADEPT_INPUT_DIR"))
      stopifnot(nzchar(input), startsWith(tolower(root), paste0(tolower(input), "/")))
      scratch <- file.path(dirname(input), "tmp")
      root_low <- tolower(root)
      scratch_low <- tolower(scratch)
      literal <- function(p) {
        if (!nzchar(p) || !file.exists(p)) return(NA_character_)
        if (!grepl("^(?:[A-Za-z]:|/|~)", p, perl=TRUE)) p <- file.path(getwd(), p)
        p <- chartr("\\", "/", p)
        p_low <- tolower(p)
        base <- if (p_low == root_low || startsWith(p_low, paste0(root_low, "/"))) root else scratch
        base_low <- tolower(base)
        if (p_low == base_low) return(base)
        if (!startsWith(p_low, paste0(base_low, "/"))) return(NA_character_)
        result <- base
        for (part in strsplit(substring(p, nchar(base)+2L), "/", fixed=TRUE)[[1L]]) {
          if (part == ".") next
          if (part == "..") {
            if (result == base) return(NA_character_)
            result <- dirname(result)
          } else {
            if (!nzchar(part) || grepl("[. ]$|:", part)) return(NA_character_)
            result <- file.path(result, part)
            if (base == scratch && !identical(Sys.readlink(result), "")) return(NA_character_)
          }
        }
        if (file.exists(result)) result else NA_character_
      }
      normalize <- function(path, winslash="\\", mustWork=NA) {
        if (!is.character(path) || anyNA(path) || !winslash %in% c("/", "\\"))
          return(original(path, winslash, mustWork))
        p <- vapply(chartr("\\", "/", path), literal, character(1L), USE.NAMES=FALSE)
        other <- is.na(p)
        if (any(other)) p[other] <- original(path[other], winslash, mustWork)
        chartr("/", winslash, p)
      }
      unlockBinding("normalizePath", baseenv())
      assign("normalizePath", normalize, baseenv())
      lockBinding("normalizePath", baseenv())
    }
  })
}
