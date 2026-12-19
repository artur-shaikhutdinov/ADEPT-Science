import React,{useEffect,useRef,useState} from "react";
import {previewBatch,applyBatch,type BatchItem,type ZoteroRow,type LibraryCall} from "../lib/zoteroBatch.ts";

type Props={
  records:ZoteroRow[];ru:boolean;call:LibraryCall;connection:{channel:string;library:string};
  pending:(id:string|null)=>void;blocked:boolean;run:(fn:()=>Promise<void>)=>Promise<void>;
  reload:()=>Promise<void>;close:()=>void;
};
export function ZoteroBatch({records,ru,call,connection,pending,blocked,run,reload,close}:Props){
  const [rows,set]=useState<BatchItem[]>([]);
  const [stage,review]=useState(false);
  const [active,start]=useState(false);
  const controller=useRef<AbortController|null>(null);
  useEffect(()=>()=>controller.current?.abort(),[]);
  const update=(row:BatchItem)=>set(old=>old.map(x=>x.source.key===row.source.key?row:x));
  const execute=(apply:boolean)=>run(async()=>{
    const task=new AbortController();
    controller.current=task;
    start(true);
    try {
      if(apply) {
        await applyBatch(call,rows,pending,update,task.signal);
        await reload();
      } else {
        review(true);
        await previewBatch(call,connection,rows,update,task.signal);
      }
    } finally {start(false);}
  });
  const count=rows.filter(x=>x.decision).length;
  return <section className="paper-materials">
    <strong>{ru?"Выбранные записи":"Selected records"} · {connection.library}</strong>
    <p>{ru?"В Zotero можно отправить только заголовки связанных записей. Перед записью отметьте каждое изменение.":"Only linked titles can be sent to Zotero. Review and select each change before applying."}</p>
    <div style={{maxHeight:"44vh",overflow:"auto",overflowWrap:"anywhere"}}>
      {!stage && records.map(source=>{
        const row=rows.find(x=>x.source.key===source.key);
        return <div key={source.key}>
          <label><input type="checkbox" checked={!!row}
            onChange={()=>set(old=>row?old.filter(x=>x.source.key!==source.key):[...old,{source,direction:"import"}])}/>
            {source.key} · {source.title}
          </label>
          {row && <select value={row.direction} aria-label={source.key}
            onChange={e=>update({...row,direction:e.target.value==="send"?"send":"import"})}>
            <option value="import">Zotero → ADEPT</option>
            {source.citationId && <option value="send">ADEPT → Zotero</option>}
          </select>}
        </div>;
      })}
      {stage && rows.map(row=><article key={row.source.key}>
        <strong>{row.source.key} · {row.direction==="send"?"ADEPT → Zotero":"Zotero → ADEPT"}</strong>
        {row.applied ? <p>✓ {row.applied}</p> : row.error ? <p role="alert">{row.error}</p> :
          !row.plan ? <p>{ru?"Не проверено":"Not reviewed"}</p> : <>
          <pre style={{whiteSpace:"pre-wrap"}}>{JSON.stringify(row.plan.before ?? null,null,2)}{"\n→\n"}{JSON.stringify(row.plan.change,null,2)}</pre>
          {!!row.plan.conflicts?.length && <p role="alert">{ru?"Конфликт":"Conflict"} · {row.plan.conflicts.join(", ")}</p>}
          <label><input type="checkbox" disabled={active || blocked} checked={!!row.decision}
            onChange={e=>update({...row,decision:e.target.checked})}/>
            {row.plan.conflicts?.length ? (ru?"Заменить конфликтующие поля":"Overwrite conflicting fields") :
              (ru?"Применить изменение":"Apply change")}
          </label>
        </>}
      </article>)}
    </div>
    <div className="p-actions">
      {active ? <button onClick={()=>controller.current?.abort()}>{ru?"Остановить после записи":"Stop after current item"}</button> : <>
        <button disabled={blocked || !(stage?count:rows.length)} onClick={()=>execute(stage)}>
          {stage?(ru?"Применить выбранное":"Apply selected"):(ru?"Предпросмотр":"Preview")} · {stage?count:rows.length}
        </button>
        <button onClick={()=>{
          for(const row of rows) if(row.plan && !row.applied && !row.uncertain)
            void call("sync.cancel",{planId:row.plan.planId}).catch(()=>{});
          close();
        }}>{ru?"Закрыть":"Close"}</button>
      </>}
    </div>
  </section>;
}
