import type {Review} from "../src/review.ts";

// IndexedDB lives in the client's profile. An action may leave the renderer only
// after the strict transaction commits. At most one unresolved action per project.
let database: Promise<IDBDatabase>|undefined;
function open() {
  return database ??= new Promise((resolve,reject)=>{
    const op=indexedDB.open("adept-review",1);
    op.onupgradeneeded=()=>op.result.createObjectStore("pending",{keyPath:"projectId"});
    op.onsuccess=()=>resolve(op.result);
    op.onerror=()=>{database=undefined;reject(op.error);};
  });
}
export async function pendingAction(projectId: string, operation:"read"|"save"|"clear", command?:Review): Promise<Review|undefined> {
  const db=await open();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("pending",operation==="read"?"readonly":"readwrite",{durability:"strict"});
    const store=tx.objectStore("pending");
    const previous=store.get(projectId);
    previous.onsuccess=()=>{
      if(operation==="save")store.add(command);
      if(operation==="clear" && previous.result?.requestId===command?.requestId)store.delete(projectId);
    };
    tx.oncomplete=()=>resolve(previous.result);
    tx.onabort=()=>reject(tx.error ?? Error("Unable to save pending review"));
    tx.onerror=()=>reject(tx.error ?? Error("Unable to access pending review"));
  });
}
