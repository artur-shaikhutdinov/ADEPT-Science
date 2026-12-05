import React,{useState,useEffect} from "react";
import {createRoot} from "react-dom/client";
import {trial} from "./trial.ts";
const api=window.adept;
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
function App(){
  const [history,setHistory]=useState(null),[detail,setDetail]=useState(null),[notebook,setNotebook]=useState([]);
  const [error,setError]=useState(""),[tab,setTab]=useState("Results"),[filter,setFilter]=useState(""),[busy,setBusy]=useState(false);
  const [log,setLog]=useState({count:0,tail:[],job:null});
  useEffect(()=>{
    let stopped=false;
    async function sync(){
      let id="",cursor=0,tail=[],sequence=-1,ready=false;
      try {
        setNotebook(await api.request("notebook"));
        while(!stopped){
          const h=await api.request("inspect");
          if(h.sequence!==sequence){sequence=h.sequence;setHistory(h);}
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
        }
      }catch(e){if(!stopped)setError(e.message);}
    }
    sync();return ()=>{stopped=true};
  },[]);
  async function act(method,...args){
    setError("");setBusy(true);
    try{const value=await api.request(method,...args);if(method==="evidence")setDetail(value);setHistory(await api.request("inspect"));}
    catch(e){setError(e.message);}finally{setBusy(false);}
  }
  const matches=history?.attempts.filter(r=>r.id.toLowerCase().includes(filter.toLowerCase()))??[];
  return <><header><strong>ADEPT Science</strong><span>Local workspace</span></header><main>
    <h1>Research timeline</h1><div className="actions"><button className="primary" disabled={busy||!history} onClick={()=>act("demo")}>{busy?"Working…":"Run oscillator"}</button>
    <input id="filter" type="search" value={filter} aria-label="Filter attempts" placeholder="Filter attempts" onChange={e=>{setFilter(e.target.value);requestAnimationFrame(()=>{window.frameComplete=true;});}}/>
    <small>{history?"Event "+history.sequence:"Connecting…"}</small></div>
    <nav>{["Results","Process output","Notebook trace"].map(t=><button key={t} aria-current={t===tab} onClick={()=>setTab(t)}>{t}</button>)}</nav>
    {error&&<p role="alert">{error}</p>}
    <span id="cursor" hidden data-count={log.count}/>
    {tab==="Results"&&<><div className="cards">{matches.map(r=><article key={r.id}><h2>{r.id}</h2>
    <p className="label">{r.published?"Published":r.review||r.execution} · {r.freshness}</p>
    <p className="period">{r.period?.toFixed(6)??"—"} s</p><p className={r.checks?.every(c=>c.passed)?"":"failed"}>{r.checks?.every(c=>c.passed)?"Checks passed":r.checks?"Check failed":"Incomplete"}</p>
    <button disabled={!r.artifact} onClick={()=>act("evidence",r.id)}>Figure &amp; evidence</button>
    {r.freshness==="current"&&r.review==="pending"&&r.checks?.every(c=>c.passed)&&<button disabled={busy} onClick={()=>act("accept",r.id,history.target,history.accepted,crypto.randomUUID())}>Accept result</button>}</article>)}</div>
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
