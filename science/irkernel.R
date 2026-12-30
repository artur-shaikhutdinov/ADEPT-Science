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
  options(defaultPackages=c("datasets","utils","grDevices","graphics","stats","methods"))
  .OptRequireMethods()
  .First.sys()
  compiler::enableJIT(3L)
  Sys.unsetenv(c("R_DEFAULT_PACKAGES", "R_ENABLE_JIT"))
}
library(IRkernel)
library(pbdZMQ)
LocalKernel <- setRefClass("AdeptLocalKernel", contains="Kernel",where=new.env(parent=asNamespace("IRkernel")), methods=list(
  initialize=function() {
    connection_info <<- list(key=uuid::UUIDgenerate())
    zmqctx <<- zmq.ctx.new()
    sockets <<- list(shell=zmq.socket(zmqctx, ZMQ.ST()$ROUTER),
                     iopub=zmq.socket(zmqctx, ZMQ.ST()$PUB))
    for (name in names(sockets)) zmq.bind(sockets[[name]],paste0("inproc://",name))
    executor <<- IRkernel:::Executor$new(send_response=.self$send_response,
      handle_stdin=.self$handle_stdin,abort_queued_messages=.self$abort_queued_messages)
    comm_manager <<- IRkernel:::CommManager$new(send_response=.self$send_response)
    runtime <- IRkernel:::runtime_env
    runtime$comm_manager <- comm_manager
  }
))
execute <- function(sources) {
  kernel <- LocalKernel$new()
  shell <- zmq.socket(kernel$zmqctx,ZMQ.ST()$DEALER)
  outputs <- zmq.socket(kernel$zmqctx,ZMQ.ST()$SUB)
  on.exit({
    for (s in c(kernel$sockets,list(shell,outputs))) zmq.close(s)
    zmq.ctx.destroy(kernel$zmqctx)
  })
  zmq.setsockopt(outputs,ZMQ.SO()$SUBSCRIBE,"")
  zmq.connect(shell,"inproc://shell")
  zmq.connect(outputs,"inproc://iopub")
  session <- uuid::UUIDgenerate()
  read_msg <- function(s,id) {
    msg <- kernel$wire_to_msg(zmq.recv.multipart(s,unserialize=FALSE))
    stopifnot(identical(msg$parent_header$msg_id,id))
    msg
  }
  run <- function(code) {
    id <- uuid::UUIDgenerate()
    header <- list(msg_type="execute_request",msg_id=id,username="adept",session=session,version="5.3")
    body <- list(code=code,silent=FALSE,store_history=TRUE,allow_stdin=FALSE,stop_on_error=TRUE)
    request <- list(header=header,metadata=list(),content=body,parent_header=list())
    zmq.send.multipart(shell,kernel$msg_to_wire(request),serialize=FALSE)
    kernel$handle_shell()
    reply <- read_msg(shell,id)
    result <- list()
    repeat {
      msg <- read_msg(outputs,id)
      kind <- msg$header$msg_type
      if (kind=="clear_output") result <- list()
      if (kind %in% c("stream","display_data","execute_result","error")) {
        out <- msg$content
        if (kind %in% c("display_data","execute_result")) out$metadata <- structure(list(),names=character())
        if (kind=="error") out$traceback <- as.list(out$traceback)
        out$output_type <- kind
        result[[length(result)+1]] <- out
      }
      if (msg$header$msg_type=="status" && msg$content$execution_state=="idle") break
    }
    list(message=id,status=reply$content$status,outputs=result)
  }
  rows <- list()
  for (source in sources) {
    row <- run(source)
    rows[[length(rows)+1]] <- row
    if (!identical(row$status,"ok")) break
  }
  rows
}
sources <- jsonlite::fromJSON(file.path(Sys.getenv("ADEPT_INPUT_DIR"),"cells.json"))
rows <- execute(sources)
cat("ADEPT_ROWS=",jsonlite::toJSON(rows,auto_unbox=TRUE,null="null",digits=NA),"\n",sep="")
