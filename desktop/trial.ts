// Both shells exercise the same React controls and wait for the next rendered frame.
const delay=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
function clickTab(name:string){
  const button=Array.from(document.querySelectorAll("nav button")).find(b=>b.textContent===name) as HTMLButtonElement;
  button.click();
}
const cursor=()=>Number(document.querySelector<HTMLElement>("#cursor")!.dataset.count);
export async function trial(api:any){
  const config=await api.ready();
  if(!config)return;
  const report:any={...config,samples:[],review:null};
  try{
    if(config.mode==="startup")await delay(1500);
    if(config.mode==="science"){
      const card=Array.from(document.querySelectorAll("article")).find(el=>el.querySelector("h2")?.textContent==="R2");
      card!.querySelector("button")!.click();
      for(let i=0;i<120&&!document.querySelector(".panel img");i++)await delay(25);
      const details=Array.from(document.querySelectorAll("details"));
      const value=(label:string)=>details.find(d=>d.querySelector("summary")?.textContent===label)!.querySelector("pre")!.textContent!;
      report.review={execution:JSON.parse(value("Execution")),input:JSON.parse(value("Inputs")),source:value("Source"),
        environment:JSON.parse(value("Environment")),svg:decodeURIComponent(document.querySelector("img")!.src.split(",").slice(1).join(",")),
        checks:Array.from(document.querySelectorAll(".panel dt")).map(el=>el.textContent)};
    }
    if(config.mode==="load"){
      clickTab("Process output");await frame();
      const field=document.querySelector<HTMLInputElement>("#filter")!;
      await api.request("load",100000,36);
      field.focus();
      for(let i=0;i<60;i++){
        const expected=performance.now()+12;
        await delay(12);
        const before=field.value;
        // Enter through the browser's editing path. The native input event drives React's filter.
        if(!document.execCommand("insertText",false,"x")||field.value!==before+"x")throw Error("Text insertion failed");
        await frame();
        report.samples.push(performance.now()-expected);
      }
      if(cursor()===0 || (await api.request("job")).state!=="running")throw Error("Input samples must overlap live log rendering");
    }
    if(config.mode==="reconnect"){
      clickTab("Process output");
      const deadline=performance.now()+90000;
      while(cursor()!==100000 && performance.now()<deadline){
        const alert=document.querySelector("[role=alert]");
        if(alert)throw Error("Renderer replay: "+alert.textContent);
        await delay(50);
      }
      if(cursor()!==100000){
        const job=await api.request("job");
        throw Error("Incomplete replay at line "+cursor()+" (worker "+job?.state+", final count "+job?.lines+")");
      }
    }
    report.cursor=cursor();report.job=await api.request("job");report.history=(await api.request("inspect")).sequence;
  }catch(e){report.error=String(e);}
  await api.finish(report);
}
