// Test-only entry point. Load the production main, preload and renderer and drive their controls.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs/promises");
const path=require("node:path");
const {setTimeout:pause}=require("node:timers/promises");
const folder=process.env.ADEPT_DRIVER;
function controls(action){
  const cards=Array.from(document.querySelectorAll("article"));
  const card=cards.find(el=>el.querySelector("h2")?.textContent==="R2");
  const label=action==="accept"?"Accept result":action==="reject"?"Reject result":"Retry original decision";
  const button=Array.from((action==="retry"?document:card??document).querySelectorAll("button")).find(b=>b.textContent===label);
  if(["accept","reject","retry"].includes(action)){
    if(!button || button.disabled)throw Error("Control unavailable: "+label);
    button.click();
  }
  return {sequence:document.querySelector(".actions small")?.textContent,card:card?.innerText,
    alert:document.querySelector("[role=alert]")?.textContent, status:[...document.querySelectorAll("[role=status]")].map(el=>el.textContent),
    pending:document.querySelector('[aria-label="Pending review"]')?.textContent, cards:cards.length,
    canAccept:!!card?.querySelector("button:not(:disabled)") && [...(card?.querySelectorAll("button")??[])].some(b=>b.textContent==="Accept result"&&!b.disabled)};
}
async function drive(){
  for(let n=1; ;n++){
    const command=path.join(folder,n+".json");
    let action;
    while(!action){
      try{action=JSON.parse(await fs.readFile(command,"utf8")).action;}
      catch(e){if(e.code!=="ENOENT")throw e;await pause(15);}
    }
    let response;
    try{
      const win=BrowserWindow.getAllWindows()[0];
      response=action==="close"?{}:await win.webContents.executeJavaScript("("+controls.toString()+")("+JSON.stringify(action)+")");
    }catch(e){response={error:e.message};}
    await fs.writeFile(command+".tmp",JSON.stringify(response));
    await fs.rename(command+".tmp",command+".reply");
    if(action==="close"){app.quit();return;}
  }
}
app.once("browser-window-created",(_,win)=>win.webContents.once("did-finish-load",()=>drive().catch(err=>{console.error(err);app.exit(1);})));
import("../dist/main.mjs").catch(err=>{console.error(err);app.exit(1);});
