# Fixed workload only. Use IRkernel's own shell dispatcher and wire format
# with no listening network endpoint or persistent connection file.
library(IRkernel)
library(pbdZMQ)
if (nzchar(Sys.getenv("ADEPT_PROBE_FILE"))) {
  stopifnot(inherits(try(readLines(Sys.getenv("ADEPT_PROBE_FILE")),silent=TRUE),"try-error"))
  sock <- try(socketConnection("127.0.0.1",as.integer(Sys.getenv("ADEPT_PROBE_PORT")),timeout=3),silent=TRUE)
  stopifnot(inherits(sock,"try-error"))
  cat("ACCESS_DENIED\n")
}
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
probe <- function() {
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
    stopifnot(identical(reply$content$status,"ok"))
    value <- NULL
    repeat {
      msg <- read_msg(outputs,id)
      if (msg$header$msg_type %in% c("execute_result","display_data")) value <- msg$content$data[["text/plain"]]
      if (msg$header$msg_type=="status" && msg$content$execution_state=="idle") break
    }
    as.numeric(sub("^\\[1\\] ", "", value))
  }
  c(run("options(digits=16); period <- function(k) 2*pi/sqrt(k); period(4)"),run("period(9)"))
}
values <- probe()
stopifnot(length(values)==2, max(abs(values-c(pi,2*pi/3))) < 1e-12)
print(values,digits=16)
