import React,{useState,useEffect,useRef} from "react";
import {createRoot} from "react-dom/client";
import {trial} from "./trial.ts";
import {pendingAction} from "./pending.ts";
import type {Review,Receipt,Decision} from "../src/review.ts";
const api={...window.adept,async request(method:string,...args:unknown[]){
  const reply=await window.adept.request(method,...args);
  if(!reply.ok)throw Object.assign(Error(reply.failure?.message ?? reply.error),{failure:reply.failure});
  return reply.value;
}};
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
function App(){
  const [history,setHistory]=useState(null),[detail,setDetail]=useState(null),[notebook,setNotebook]=useState([]);
  const [error,setError]=useState(""),[tab,setTab]=useState("Results"),[filter,setFilter]=useState(""),[busy,setBusy]=useState(false);
  const [log,setLog]=useState({count:0,tail:[],job:null});
  const [connected,setConnected]=useState(false),[connectionError,setConnectionError]=useState("");
  const [pending,setPending]=useState<Review>(),[notice,setNotice]=useState("");
  const [reasons,setReasons]=useState<Record<string,string>>({});
  const sending=useRef(false),reconcile=useRef(true);
  function showReceipt(r:Receipt){
    return r.candidate+" "+r.decision.toLowerCase()+" by "+(r.actor??"unknown")+" · event "+r.seq;
  }
  async function recover(projectId:string){
    if(sending.current)return;
    const saved=await pendingAction(projectId,"read");
    if(sending.current)return;
    if(saved){
      const receipt=await api.request("receipt",saved.requestId,projectId);
      if(sending.current)return;
      if(receipt){
        await pendingAction(projectId,"clear",saved);
        setError("");setNotice(showReceipt(receipt));setPending(undefined);
      }else setPending(saved);
    }else setPending(undefined);
    reconcile.current=false;
  }
  async function sendReview(command:Review, retry=false){
    if(sending.current)return;
    sending.current=true;setBusy(true);setError("");setNotice("");
    try{
      if(!retry)await pendingAction(command.projectId,"save",command);
      const receipt=await api.request("review",command);
      await pendingAction(command.projectId,"clear",command);
      setPending(undefined);setNotice(showReceipt(receipt));
    }catch(e){
      if(["REVIEW_CONFLICT","CANDIDATE_INELIGIBLE","REQUEST_ID_REUSED","INVALID_REQUEST","PROJECT_MISMATCH"].includes(e.failure?.code)){
        await pendingAction(command.projectId,"clear",command);
        setPending(undefined);
        const winning=e.failure.details?.review;
        setError(e.failure.code+" · "+e.message+(winning?.decision?" · "+showReceipt(winning):""));
      }else{
        setConnected(false);setError("Review status needs checking. "+e.message);
      }
    }finally{reconcile.current=true;sending.current=false;setBusy(false);}
  }
  function decide(candidate:string, decision:Decision){
    sendReview({projectId:history.projectId,bindingId:history.bindingId,candidate,decision,requestId:crypto.randomUUID(),
      expectedAccepted:history.accepted,expectedTarget:history.target,
      ...(decision==="Rejected" && reasons[candidate]?{reason:reasons[candidate]}:{})});
  }
  useEffect(()=>{
    let stopped=false;
    async function sync(){
      let id="",cursor=0,tail=[],sequence=-1,ready=false,projectId="";
      while(!stopped){
        try {
          if(sequence<0){
            const h=await api.request("inspect");
            projectId=h.projectId;
            setNotebook(await api.request("notebook"));
            await recover(projectId);
            setHistory(h);sequence=h.sequence;
          }else{
            const page=await api.request("subscribe",sequence,projectId,true);
            for(const event of page.events){
              if(event.projectId!==projectId || event.seq!==sequence+1)throw Error("Journal cursor interrupted");
              sequence=event.seq;
            }
            if(page.snapshot){setHistory(page.snapshot);reconcile.current=true;}
            if(reconcile.current)await recover(projectId);
          }
          if(stopped)return;
          setConnected(true);setConnectionError("");
          const job=await api.request("job");
          let hasBacklog=false;
          if(job){
            if(job.id!==id){id=job.id;cursor=0;tail=[];}
            const page=await api.request("lines",id,cursor,1000);
            for(const line of page.lines){
              if(line!==String(cursor++).padStart(6,"0"))throw Error("Log sequence interrupted");
            }
            tail=tail.concat(page.lines).slice(-24);
            setLog({count:cursor,tail,job});
            hasBacklog=page.next<page.total;
          }
          if(!ready){ready=true;requestAnimationFrame(()=>trial(api).catch(e=>setError(e.message)));}
          if(!hasBacklog)await pause(40);
        }catch(e){
          if(stopped)return;
          setConnectionError(e.message);setConnected(false);
          // Preserve the applied cursor across a transport break. Inspect also restarts a stopped writer.
          try{
            const state=await api.request("inspect");
            if(state.projectId!==projectId || sequence>state.sequence || e.failure?.code==="INVALID_REQUEST" || e.message==="Journal cursor interrupted")sequence=-1;
          }catch{}
          reconcile.current=true;await pause(300);
        }
      }
    }
    sync();return ()=>{stopped=true};
  },[]);
  async function act(method,...args){
    setError("");setBusy(true);
    try{const value=await api.request(method,...args);if(method==="evidence")setDetail(value);}
    catch(e){setError(e.message);}finally{setBusy(false);}
  }
  const matches=history?.attempts.filter(r=>r.id.toLowerCase().includes(filter.toLowerCase()))??[];
  return <><header><strong>ADEPT Science</strong><span>Local workspace</span></header><main>
    <h1>Research timeline</h1><div className="actions"><button className="primary" disabled={busy||!history} onClick={()=>act("demo")}>{busy?"Working…":"Run oscillator"}</button>
    <input id="filter" type="search" value={filter} aria-label="Filter attempts" placeholder="Filter attempts" onChange={e=>{setFilter(e.target.value);requestAnimationFrame(()=>{window.frameComplete=true;});}}/>
    <small>{history?"Event "+history.sequence:"Connecting…"}</small></div>
    <nav>{["Results","Process output","Notebook trace"].map(t=><button key={t} aria-current={t===tab} onClick={()=>setTab(t)}>{t}</button>)}</nav>
    {error&&<p role="alert">{error}</p>}
    {connectionError&&<p role="status">Reconnecting · {connectionError}</p>}
    {notice&&<p role="status">{notice}</p>}
    {pending&&<section aria-label="Pending review"><p>No receipt for {pending.decision.toLowerCase()} · {pending.candidate}. Request {pending.requestId}</p>
      <button disabled={busy||!connected} onClick={()=>sendReview(pending,true)}>Retry original decision</button></section>}
    <span id="cursor" hidden data-count={log.count}/>
    {tab==="Results"&&<><div className="cards">{matches.map(r=><article key={r.id}><h2>{r.id}</h2>
    <p className="label">{r.published?"Published":r.review||r.execution} · {r.freshness}</p>
    <p className="period">{r.period?.toFixed(6)??"—"} s</p><p className={r.checks?.every(c=>c.passed)?"":"failed"}>{r.checks?.every(c=>c.passed)?"Checks passed":r.checks?"Check failed":"Incomplete"}</p>
    <button disabled={!r.artifact} onClick={()=>act("evidence",r.id)}>Figure &amp; evidence</button>
    {r.receipt&&<p>{showReceipt(r.receipt)}{r.receipt.reason&&" · "+r.receipt.reason}</p>}
    {r.review==="pending"&&<div>
      {r.freshness==="current"&&r.checks?.every(c=>c.passed)&&<button disabled={busy||!connected||!!pending} onClick={()=>decide(r.id,"Accepted")}>Accept result</button>}
      <input aria-label={"Reason for rejecting "+r.id} placeholder="Reason (optional)" maxLength={2048} value={reasons[r.id]??""} onChange={e=>setReasons({...reasons,[r.id]:e.target.value})}/>
      <button disabled={busy||!connected||!!pending} onClick={()=>decide(r.id,"Rejected")}>Reject result</button></div>}</article>)}</div>
    {!history?.attempts.length&&<p>Run the oscillator to compare its symbolic and numerical solutions.</p>}
    {detail&&<section className="panel"><h2>{detail.manifest.attempt.attemptId} · evidence</h2>
    <img alt="Oscillator displacement over two periods" src={"data:image/svg+xml;charset=utf-8,"+encodeURIComponent(detail.svg)}/>
    <dl>{detail.manifest.checks.map(c=><React.Fragment key={c.name}><dt>{c.name} · {c.passed?"Passed":"Failed"}</dt><dd>{c.criterion} · {c.observed}</dd></React.Fragment>)}</dl>
    {Object.entries({Execution:detail.manifest.attempt,Inputs:detail.input,Environment:detail.environment,Source:detail.source}).map(([k,v])=><details key={k}><summary>{k}</summary><pre>{typeof v==="string"?v:JSON.stringify(v,null,2)}</pre></details>)}</section>}</>}
    {tab==="Process output"&&<section className="panel"><h2>Worker output</h2><div className="actions"><button disabled={log.job?.state==="running"} onClick={()=>act("load",100000,10)}>Run 100,000 lines</button>
    <button disabled={log.job?.state!=="running"} onClick={()=>act("cancel",log.job.id)}>Cancel process tree</button></div><p>{log.count.toLocaleString()} lines · {log.job?.state||"idle"}</p><pre>{log.tail.join("\n")}</pre></section>}
    {tab==="Notebook trace"&&<section className="panel"><h2>Executed cell revisions</h2><p>Cell A was edited to k=9 before B2. The kernel still held k=4.</p><dl>{notebook.map(n=><React.Fragment key={n.id}><dt>{n.id}</dt><dd>{n.status==="unknown"?"Unknown provenance":n.execution.revision+" · predecessors: "+(n.predecessors.map(p=>p.executionId+" ("+p.revision+")").join(", ")||"none")}</dd></React.Fragment>)}</dl></section>}
    </main></>;
}
createRoot(document.getElementById("root")!).render(<App/>);
