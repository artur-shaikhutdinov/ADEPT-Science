(() => {
  let sequence=0;
  const diagnostic=text=>window.ipc.postMessage(JSON.stringify({id:0,method:"diagnostic",args:[String(text).slice(0,450)]}));
  window.addEventListener("error",event=>diagnostic(event.message||"Resource failed to load"),true);
  window.addEventListener("unhandledrejection",event=>diagnostic(event.reason));
  window.addEventListener("DOMContentLoaded",()=>diagnostic("DOM ready"));
  const pending=new Map();
  window.adeptReply=(id,response)=>{
    const pair=pending.get(id);if(!pair)return;pending.delete(id);
    if(response.ok)pair.resolve(response.value);else pair.reject(Error(response.error));
  };
  function invoke(method,args){
    const id=++sequence;
    return new Promise((resolve,reject)=>{
      pending.set(id,{resolve,reject});
      window.ipc.postMessage(JSON.stringify({id,method,args}));
    });
  }
  window.adept=Object.freeze({request:(method,...args)=>invoke(method,args),
    ready:()=>invoke("trial/ready",[]),finish:data=>invoke("trial/finish",[data])});
})();
