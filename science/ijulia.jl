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
const MQ = IJulia.ZMQ
const session = string(uuid4())
profile = Dict{String,Any}("transport"=>"inproc", "ip"=>session, "key"=>string(uuid4()),
    "shell_port"=>1, "iopub_port"=>2, "stdin_port"=>3, "control_port"=>4, "hb_port"=>5)
function calculate(kernel, shell, outputs, code, out_io=nothing, err_io=nothing)
    id = string(uuid4())
    header = Dict("msg_type"=>"execute_request", "version"=>"5.4", "msg_id"=>id,
                  "session"=>session, "username"=>"adept")
    content = Dict{String,Any}("code"=>code, "silent"=>false, "store_history"=>true,
        "user_expressions"=>Dict(), "allow_stdin"=>false, "stop_on_error"=>true)
    IJulia.send_ipython(shell,kernel,IJulia.Msg(String[],header,content))
    reply = IJulia.recv_ipython(shell,kernel)
    @assert reply.parent_header["msg_id"] == id
    result = Any[]
    while true
        m = IJulia.recv_ipython(outputs,kernel)
        get(m.parent_header,"msg_id",nothing)==id || continue
        kind = m.header["msg_type"]
        kind=="status" && m.content["execution_state"]=="idle" && break
        if kind in ("stream","display_data","execute_result","error")
            push!(result,merge(m.content,Dict("output_type"=>kind)))
        elseif kind=="clear_output"
            empty!(result)
            for s in (out_io, err_io)
                if s !== nothing
                    flush(s)
                    truncate(s, 0)
                    seekstart(s)
                end
            end
        end
    end
    return (;message=id,status=reply.content["status"],outputs=result)
end
let _adept_nonce = pop!(ENV, "ADEPT_FRAME_NONCE", "")
    sources = IJulia.JSONX.parse(read(joinpath(@__DIR__,"cells.json"),String))
    values_seen = IJulia.Kernel(profile; capture_stdout=false,capture_stderr=false,capture_stdin=false) do kernel
        shell = MQ.Socket(kernel.zmq_context[], MQ.DEALER)
        outputs = MQ.Socket(kernel.zmq_context[], MQ.SUB)
        try
            for (port,s) in enumerate((shell,outputs))
                kernel.socket_locks[s]=ReentrantLock()
                s===outputs && MQ.subscribe(s,"")
                MQ.connect(s,"inproc://$session:$port")
            end
            rows = Any[]
            for source in sources
                # Windows named pipes for IJulia's async stdio tasks cannot be opened in AppContainer.
                row = mktemp() do _, out
                    mktemp() do _, err
                        reply = redirect_stdio(stdout=out,stderr=err) do
                            calculate(kernel,shell,outputs,source,out,err)
                        end
                        for (name, stream) in (("stderr",err),("stdout",out))
                            flush(stream)
                            seekstart(stream)
                            text = String(read(stream,4194305))
                            sizeof(text) <= 4194304 || error("Output limit exceeded")
                            isempty(text) || pushfirst!(reply.outputs,Dict("output_type"=>"stream","name"=>name,"text"=>text))
                        end
                        reply
                    end
                end
                push!(rows,row)
                if isfile(joinpath(@__DIR__,"live"))
                    println("\nADEPT_CELL_",_adept_nonce,"=",length(rows),":",IJulia.JSONX.json(row))
                    flush(stdout)
                    nextfile = joinpath(@__DIR__,"live-"*string(length(rows)+1)*".json")
                    while !isfile(nextfile)
                        sleep(0.05)
                    end
                    push!(sources,IJulia.JSONX.parse(read(nextfile,String)))
                else
                    row.status=="ok" || break
                end
            end
            rows
        finally
            close(shell)
            close(outputs)
        end
    end
    println("\nADEPT_ROWS_",_adept_nonce,"=",IJulia.JSONX.json(values_seen))
end
