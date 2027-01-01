# Fixed feasibility workload only. No project code, sockets outside this
# process, connection files or externally supplied commands.
# GetLongPathNameW reads inaccessible parent folders under AppContainer.
# Check the exact filename against the granted directory's entries instead.
if Sys.iswindows() && haskey(ENV,"ADEPT_INPUT_DIR")
    function Base.isfile_casesensitive(file::String)
        Base.isaccessiblefile(file) || return false
        basename(file) in readdir(dirname(file))
    end
    Base._require_world_age[] = Base.get_world_counter()
end
using IJulia, UUIDs, Sockets
if haskey(ENV,"ADEPT_PROBE_FILE")
    denied = try
        read(ENV["ADEPT_PROBE_FILE"], String)
        false
    catch e
        e isa SystemError || e isa Base.IOError || rethrow()
        true
    end
    @assert denied
    reached = try
        close(connect(ip"127.0.0.1",parse(Int, ENV["ADEPT_PROBE_PORT"])))
        true
    catch e
        e isa Base.IOError || rethrow()
        false
    end
    @assert !reached
    println("ACCESS_DENIED")
end
const MQ = IJulia.ZMQ
const session = string(uuid4())
profile = Dict{String,Any}("transport"=>"inproc", "ip"=>session, "key"=>string(uuid4()),
    "shell_port"=>1, "iopub_port"=>2, "stdin_port"=>3, "control_port"=>4, "hb_port"=>5)
function calculate(kernel, shell, outputs, code)
    id = string(uuid4())
    header = Dict("msg_type"=>"execute_request", "version"=>"5.4", "msg_id"=>id,
                  "session"=>session, "username"=>"adept")
    content = Dict{String,Any}("code"=>code, "silent"=>false, "store_history"=>true,
        "user_expressions"=>Dict(), "allow_stdin"=>false, "stop_on_error"=>true)
    IJulia.send_ipython(shell,kernel,IJulia.Msg(String[],header,content))
    reply = IJulia.recv_ipython(shell,kernel)
    @assert reply.parent_header["msg_id"] == id && reply.content["status"] == "ok"
    result = nothing
    while true
        m = IJulia.recv_ipython(outputs,kernel)
        get(m.parent_header,"msg_id",nothing)==id || continue
        kind = m.header["msg_type"]
        kind=="status" && m.content["execution_state"]=="idle" && break
        if kind=="execute_result"
            result=parse(Float64,m.content["data"]["text/plain"])
        end
    end
    return result
end
values_seen = IJulia.Kernel(profile; capture_stdout=false,capture_stderr=false,capture_stdin=false) do kernel
    shell = MQ.Socket(kernel.zmq_context[], MQ.DEALER)
    outputs = MQ.Socket(kernel.zmq_context[], MQ.SUB)
    try
        for (port,s) in enumerate((shell,outputs))
            kernel.socket_locks[s]=ReentrantLock()
            s===outputs && MQ.subscribe(s,"")
            MQ.connect(s,"inproc://$session:$port")
        end
        [calculate(kernel,shell,outputs,s) for s in ("k=4; 2pi/sqrt(k)", "k=9; 2pi/sqrt(k)")]
    finally
        close(shell)
        close(outputs)
    end
end
@assert values_seen ≈ [pi,2pi/3]
println(values_seen)
