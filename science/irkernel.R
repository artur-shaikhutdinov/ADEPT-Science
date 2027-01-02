if (.Platform$OS.type == "windows") {
  # --vanilla suppresses site startup in the main kernel. R CMD uses the same read-only profile.
  sys.source(Sys.getenv("R_PROFILE"), envir=new.env(parent=baseenv()))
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
local({
  nonce <- Sys.getenv("ADEPT_FRAME_NONCE", "")
  Sys.unsetenv("ADEPT_FRAME_NONCE")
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
    read_msg <- function(s,id,skip_other=FALSE) {
      repeat {
        msg <- kernel$wire_to_msg(zmq.recv.multipart(s,unserialize=FALSE))
        if (identical(msg$parent_header$msg_id,id)) return(msg)
        if (!skip_other) stop("Unexpected shell reply")
      }
    }
    run <- function(code) {
      id <- uuid::UUIDgenerate()
      header <- list(msg_type="execute_request",msg_id=id,username="adept",session=session,version="5.3")
      body <- list(code=code,silent=FALSE,store_history=TRUE,allow_stdin=FALSE,stop_on_error=TRUE)
      request <- list(header=header,metadata=list(),content=body,parent_header=list())
      zmq.send.multipart(shell,kernel$msg_to_wire(request),serialize=FALSE)
      kernel$handle_shell()
      reply <- read_msg(shell,id,FALSE)
      result <- list()
      repeat {
        msg <- read_msg(outputs,id,TRUE)
        kind <- msg$header$msg_type
        if (kind=="clear_output") result <- list()
        if (kind %in% c("stream","display_data","execute_result","error")) {
          out <- msg$content
          if (kind %in% c("display_data","execute_result")) {
            if (is.null(out$metadata) || length(out$metadata)==0L) out$metadata <- structure(list(),names=character())
          }
          if (kind=="error") out$traceback <- as.list(out$traceback)
          out$output_type <- kind
          result[[length(result)+1]] <- out
        }
        if (msg$header$msg_type=="status" && msg$content$execution_state=="idle") break
      }
      list(message=id,status=reply$content$status,outputs=result)
    }
    rows <- list()
    input <- Sys.getenv("ADEPT_INPUT_DIR")
    live <- file.exists(file.path(input,"live"))
    while (length(rows)<length(sources)) {
      source <- sources[[length(rows)+1]]
      row <- run(source)
      rows[[length(rows)+1]] <- row
      if (live) {
        cat("\nADEPT_CELL_",nonce,"=",length(rows),":",jsonlite::toJSON(row,auto_unbox=TRUE,null="null",digits=NA),"\n",sep="")
        flush(stdout())
        nextFile <- file.path(input,paste0("live-",length(rows)+1,".json"))
        while (!file.exists(nextFile)) Sys.sleep(0.05)
        sources <- c(sources,jsonlite::fromJSON(nextFile))
      } else if (!identical(row$status,"ok")) break
    }
    rows
  }
  sources <- jsonlite::fromJSON(file.path(Sys.getenv("ADEPT_INPUT_DIR"),"cells.json"))
  rows <- execute(sources)
  cat("\nADEPT_ROWS_",nonce,"=",jsonlite::toJSON(rows,auto_unbox=TRUE,null="null",digits=NA),"\n",sep="")
})
