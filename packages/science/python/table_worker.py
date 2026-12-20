"""Bounded-memory tabular worker. Only the host supplies paths and SQL identifiers."""
import csv, datetime, hashlib, io, itertools, json, math, os, re, sqlite3, sys
from pathlib import Path

LIMIT=8*1024*1024
csv.field_size_limit(LIMIT)

def records(f):
    decoder=json.JSONDecoder()
    buf=''
    def token():
        nonlocal buf
        while not buf.strip():
            buf=f.read(65536)
            if not buf: return ''
        buf=buf.lstrip()
        return buf[0]
    def expect(c):
        nonlocal buf
        if token()!=c: raise ValueError('Expected '+c)
        buf=buf[1:]
    def value():
        nonlocal buf
        token()
        while True:
            try:
                v,n=decoder.raw_decode(buf)
                buf=buf[n:]
                return v
            except json.JSONDecodeError:
                chunk=f.read(65536)
                if not chunk or len(buf)>LIMIT: raise
                buf+=chunk
    obj=token()=='{'
    if obj: expect('{')
    meta={}
    while True:
        key='rows'
        if obj:
            key=value()
            expect(':')
        if key=='rows':
            expect('[')
            if token()!=']':
                while True:
                    yield value(),meta
                    if token()!=',':break
                    expect(',')
            expect(']')
        else:meta[key]=value()
        if not obj or token()!=',':break
        expect(',')
    if obj:
        expect('}')
        if meta.get('schema')!='adept.table.v1':raise ValueError('Invalid table schema')
    if token():raise ValueError('Trailing JSON')

def parse(file,p):
    if isinstance(file,list):
        for i,part in enumerate(file):
            yield from parse(part,{**p,'header':i==0})
        return
    with open(file,encoding={'cp1251':'cp1251','utf8':'utf-8-sig'}[p.get('encoding','utf8')],newline='') as f:
        if p['format']=='json':
            # canonical tables may place columns before rows; other order uses a metadata pass
            meta={}
            if f.read(1024).lstrip().startswith('{'):
                f.seek(0)
                for _,meta in records(f):
                    if 'columns' in meta:break
            f.seek(0)
            names=None
            for obj,_ in records(f):
                if isinstance(obj,dict):
                    if names is None:names=list(obj)
                    if obj.keys()!=set(names):raise ValueError('Inconsistent keys')
                    yield names,[obj[k] for k in names]
                else:
                    if not isinstance(obj,list) or 'columns' not in meta:raise ValueError('Expected table object')
                    yield meta['columns'],obj
        else:
            sep=p.get('separator') or ('\t' if p['format']=='tsv' else ',')
            if sep not in (',',';','\t'):raise ValueError('Delimiter')
            def lines():
                for line in iter(lambda:f.readline(LIMIT+1),''):
                    if len(line)>LIMIT:raise ValueError('Line too long')
                    yield line
            rows=csv.reader(lines(),delimiter=sep,strict=True)
            header=next(rows) if p.get('header',True) else None
            for row in rows:
                yield header or ['C'+str(i+1) for i in range(len(row))],row

def cell(x,t,p):
    if x is None or x in p.get('missing',['']):return None
    if isinstance(x,(dict,list)):raise ValueError('Nested cell')
    s=str(x)
    if t=='string': return s
    if t=='datetime':
        datetime.datetime.fromisoformat(s)
        return s
    if t=='boolean':return {'true':1,'false':0,'0':0,'1':1}[s.lower()]
    if t=='integer':
        n=int(s)
        if abs(n)>=2**53:raise ValueError('Unsafe integer')
        return n
    if t!='number':raise ValueError('Type')
    n=float(s.replace(',','.') if p.get('decimal')==',' else s)
    if not math.isfinite(n):raise ValueError('Non-finite')
    return n

def preview(file,p):
    part=list(itertools.islice(parse(file,p),50))
    if not part:raise ValueError('No data')
    columns=[]
    for i,h in enumerate(part[0][0]):
        if isinstance(h,dict):
            columns.append(h)
            continue
        for t in ['integer','number','boolean','datetime','string']:
            try:
                for _,row in part:cell(row[i],t,p)
                break
            except (KeyError,ValueError,IndexError):pass
        columns.append(dict(id='c'+str(i),label=h or 'C'+str(i+1),type=t,nullable=True))
    return dict(columns=columns,rows=[row for _,row in part[:10]])

def connect(db):
    con=sqlite3.connect(db)
    con.execute('pragma temp_store=FILE')
    con.execute('pragma cache_size=-16384')
    return con

def index(file,db,cols,p):
    tmp=db+'.building'
    Path(tmp).unlink(missing_ok=True)
    con=connect(tmp)
    con.execute('pragma journal_mode=OFF')
    con.execute('create table t('+','.join('c%d '%i+dict(number='real',integer='integer',boolean='integer',datetime='text',string='text')[c['type']] for i,c in enumerate(cols))+')')
    count=0
    def values():
        nonlocal count
        for count,(_,row) in enumerate(parse(file,p),1):
            if len(row)!=len(cols):raise ValueError(f'Row {count}: invalid width')
            data=[]
            for col,x in zip(cols,row):
                try:
                    val=cell(x,col['type'],p)
                    if val is None and not col['nullable']:raise ValueError('Missing')
                except (ValueError,KeyError) as ex:raise ValueError(f"Row {count}, {col['id']}: expected {col['type']}") from ex
                data.append(val)
            yield data
            if count%100000==0:print(count,file=sys.stderr,flush=True)
    try:
        con.executemany('insert into t values('+','.join('?'*len(cols))+')',values())
        if not count:raise ValueError('Empty table')
        con.execute('create table info(n integer)')
        con.execute('insert into info values(?)',(count,))
        con.commit()
    finally:con.close()
    os.replace(tmp,db)
    return count

def query(con,cols,q,action,out):
    ids=[c['id'] for c in cols]
    def field(k):return 'c'+str(ids.index(k))
    args=[]
    where=[]
    if q.get('search'):
        where.append('('+' or '.join('instr(lower('+field(k)+'),lower(?))' for k in ids)+')')
        args.extend([q['search']]*len(ids))
    tests=[]
    for test in q.get('filters',[]):
        k=test['id']
        op=test['op']
        if op in ['null','present']:tests.append(field(k)+(' is null' if op=='null' else ' is not null'))
        elif op in ['=','!=','>','>=','<','<=']:
            tests.append(field(k)+op+'?')
            args.append(test['value'])
        else:raise ValueError('Filter')
    if tests:where.append('('+(' or ' if q.get('any') else ' and ').join(tests)+')')
    if (action.startswith('plot.') or action=='data.export') and q.get('xRange'):
        where.append(field(q['x'])+' between ? and ?')
        args.extend(map(float,q['xRange']))
    base=' from t'+(' where '+' and '.join(where) if where else '')
    order=' order by '+','.join([field(s['id'])+(' desc' if s.get('desc') else '') for s in q.get('sort',[])]+['rowid'])
    n=con.execute('select count(*)'+base,args).fetchone()[0] if where else con.execute('select n from info').fetchone()[0]
    keys=q.get('columns') or ids
    select='select rowid,'+','.join(map(field,keys))
    if action=='table.query':
        offset=max(0,int(q.get('offset',0)))
        if q.get('rowId'):
            pos=con.execute('select pos from (select rowid as id,row_number() over ('+order+')-1 pos'+base+') where id=?',args+[q['rowId']]).fetchone()
            if not pos:raise ValueError('Row outside selection')
            offset=pos[0]
        rows=[]
        size=0
        paging=' limit 200 offset ?'
        params=args+[offset]
        if not where and not q.get('sort'):
            paging=' where rowid>? order by rowid limit 200'
            order=''
        for row in con.execute(select+base+order+paging,params):
            size+=sum(len(x.encode()) if isinstance(x,str) else 20 for x in row)
            if size>2000000:
                if not rows:raise ValueError('Row exceeds display budget')
                break
            rows.append([row[0]]+[bool(v) if v is not None and cols[ids.index(k)]['type']=='boolean' else v for k,v in zip(keys,row[1:])])
        return dict(total=n,rows=rows,offset=offset)
    if action=='data.export':
        with open(out,'x',newline='',encoding='utf-8-sig' if q.get('bom') else 'utf8') as f:
            writer=csv.writer(f,delimiter=q.get('separator',','))
            def safe(x):return "'"+x if q.get('safe',True) and isinstance(x,str) and re.match(r'^[\s]*[=+@-]',x) else x
            writer.writerow([safe(c['label']+(' ['+c['unit']+']' if c.get('unit') else '')) for c in (cols[ids.index(k)] for k in keys)])
            limit=''
            if q.get('rowRange') is not None:
                start,end=q['rowRange']
                if type(start)!=int or type(end)!=int or not 0<=start<=end<n:raise ValueError('Selection outside result')
                n=end-start+1
                limit=' limit ? offset ?'
                args.extend([n,start])
            for row in con.execute(select+base+order+limit,args):writer.writerow(map(safe,row[1:]))
        return dict(rows=n)
    if action=='table.statistics':
        import numpy as np
        stats={}
        for k in keys:
            if cols[ids.index(k)]['type'] not in ('number','integer'):continue
            col=field(k)
            sql='select '+col+base+(' and ' if where else ' where ')+col+' is not null'
            m=mean=m2=0
            cur=con.execute(sql,args)
            while rows:=cur.fetchmany(32768):
                a=np.asarray(rows,dtype=float)
                dx=float(a.mean())-mean
                m2+=float(a.var())*len(a)+dx**2*m*len(a)/(m+len(a))
                mean+=dx*len(a)/(m+len(a))
                m+=len(a)
            s=stats[k]=dict(N=n,n=m,missing=n-m,mean=mean if m else None,s=math.sqrt(m2/(m-1)) if m>1 else None,sigma=math.sqrt(m2/m) if m else None)
            if m:
                ranks=[i*(m-1)/4 for i in range(5)]
                needed={v for x in ranks for v in (math.floor(x),math.ceil(x))}
                got={i:v for i,(v,) in enumerate(con.execute(sql+' order by '+col,args)) if i in needed}
                for name,r in zip(['min','Q1','median','Q3','max'],ranks):
                    s[name]=got[int(r)]+(got[math.ceil(r)]-got[int(r)])*(r-int(r))
        return stats
    x,y=q['x'],q['y']
    sig=q.get('sigma')
    fields=[x,y]+([sig] if sig else [])
    if action.startswith('plot.'):
        fields=[x]+(q.get('ys') or [y])+[k for k in (sig,q.get('low'),q.get('high')) if k]
        sql='select rowid,'+','.join(map(field,fields))+base
        if action=='plot.nearest':
            at=float(q['at'])
            if q.get('original') and q.get('nearY') is not None:
                fx,fy=field(x),field(q.get('pickY') or y)
                distance='((%s-?)/?)*((%s-?)/?)'
                order='+'.join(distance%(f,f) for f in [fx,fy])
                params=args+[at,max(1e-30,float(q["spanX"]))]*2+[float(q["nearY"]),max(1e-30,float(q["spanY"]))]*2
                return con.execute(sql+(' and ' if where else ' where ')+fx+' is not null and '+fy+' is not null order by '+order+',rowid limit 1',params).fetchone()
            test=sql+(' and '  if where else ' where ')+field(q.get('pickY') or y)+' is not null and '+field(x)
            choices=[con.execute(test+op+'? order by '+field(x)+direction+' limit 1',args+[at]).fetchone() for op,direction in [('<=',' desc'),('>=',' asc')]]
            return min(filter(bool,choices),key=lambda r:(abs(r[1]-at),r[0]),default=None)
        rows=[]
        # For unordered observations keep representatives in X/Y space as well as
        # the acquisition-order envelope. Row ids restore the original ordering.
        spatial=q.get("original") and n>2000
        axes=[field(k) for k in [x]+(q.get("ys") or [y])]
        if spatial:
            bounds=con.execute("select "+",".join("min("+k+"),max("+k+")" for k in axes)+base,args).fetchone()
            def cell(index,value):
                lo,hi=bounds[2*index:2*index+2]
                return int(31*(value-lo)/(hi-lo or 1))
            occupied=set()
        step=max(1,math.ceil(n/1000)) if n>2000 else 1
        if n>10000 and not q.get('original'):
            con.execute('create index if not exists ix_'+field(x)+' on t('+field(x)+')')
        cursor=con.execute(sql+(' order by rowid' if q.get('original') else ' order by '+field(x)+',rowid'),args)
        while block:=cursor.fetchmany(min(step,32768)):
            if step==1:
                rows.extend(block)
                continue
            keep={0,len(block)-1}
            for j in range(2,2+len(q.get('ys') or [y])):
                valid=[]
                missing=False
                for i,r in enumerate(block):
                    if r[1] is None or r[j] is None:
                        if not missing:keep.add(i)
                        missing=True
                        continue
                    if missing:keep.add(i)
                    missing=False
                    valid.append(i)
                    if spatial:
                        key=(j,cell(0,r[1]),cell(j-1,r[j]))
                        if key not in occupied:
                            occupied.add(key)
                            keep.add(i)
                if valid:
                    keep.update([min(valid,key=lambda i:block[i][j]),max(valid,key=lambda i:block[i][j])])
                    # Keep both sides of log-domain transitions even on linear previews.
                    for axis in (1,j):
                        for left,right in zip(valid,valid[1:]):
                            if (block[left][axis]>0)!=(block[right][axis]>0):
                                keep.update((left,right))
            rows.extend(block[i] for i in sorted(keep))
            if len(rows)>max(20000,100000//len(fields)):
                raise ValueError("Too many discontinuities for a single plot. Filter the range.")
        return dict(total=n,rows=rows,fields=fields,ranged=bool(q.get("xRange")))
    valid=' and '.join(field(k)+' is not null' for k in fields)
    subset=base+(' and ' if where else ' where ')+valid
    count=con.execute('select count(*)'+subset,args).fetchone()[0]
    if sig and con.execute('select 1'+subset+' and '+field(sig)+'<=0 limit 1',args).fetchone():raise ValueError('σ must be positive')
    if q['model']=='power' and con.execute('select 1'+subset+' and '+field(x)+'<=0 limit 1',args).fetchone():raise ValueError('Power requires x > 0')
    if action=='calibration.preview':return dict(total=n,valid=count,excluded=n-count)
    sql='select rowid,'+','.join(map(field,fields))+subset+' order by rowid'
    return fit(con,sql,args,q,count,n,out)

def fit(con,sql,args,q,n,total,out):
    import numpy as np
    from scipy.optimize import curve_fit
    from pint import UnitRegistry
    u=UnitRegistry()
    for unit in q.get('units',[]):u.parse_units(unit or '1')
    model=q['model']
    weighted=bool(q.get('sigma'))
    if weighted:
        yu,su=q['units'][1:]
        if u.parse_units(yu or '1')!=u.parse_units(su or '1') and su!='delta_'+yu:raise ValueError('σ and Y units must match')
    d=dict(linear=2,quadratic=3,power=2,exponential=2)[model]
    if n<=d:raise ValueError('Insufficient degrees of freedom')
    def chunks():
        cur=con.execute(sql,args)
        while rows:=cur.fetchmany(32768):
            a=np.array(rows,float).T
            yield a[0],a[1],a[2],a[3] if weighted else np.ones(len(rows))
    def evaluate(x,p):
        if model in ('linear','quadratic'):
            J=np.vander(x,d)
            return J@p,J
        z=x if model=='exponential' else np.log(x)
        e=np.exp(p[1]*z)
        return p[0]*e,np.column_stack((e,p[0]*e*z))
    p=np.array([1.,0.] if d==2 else [0.,1.,0.])
    small=n<=32768 and not q.get('block')
    if small:
        _,x,y,w=next(chunks())
        p,_=curve_fit(lambda x,*p:evaluate(x,p)[0],x,y,p0=p,sigma=w,absolute_sigma=weighted,maxfev=10000)
    else:
        for iteration in range(80):
            R=np.empty((0,d+1))
            for _,x,y,w in chunks():
                v,J=evaluate(x,p)
                R=np.linalg.qr(np.vstack((R,np.column_stack((J,y-v))/w[:,None])),mode='r')
            step=np.linalg.solve(R[:d,:d],R[:d,d])
            p+=step
            if np.linalg.norm(step)<1e-11*(1+np.linalg.norm(p)):break
        else:raise ValueError('Fit did not converge')
    factor=np.empty((0,d))
    rss=chi=mean=tss=used=0
    selected=hashlib.sha256()
    points=[]
    with open(out,'x',newline='',encoding='utf8') as f:
        wr=csv.writer(f)
        wr.writerow(['id','x','y','sigma','fit','residual'])
        for row,x,y,w in chunks():
            v,J=evaluate(x,p)
            r=y-v
            selected.update(row.astype('<i8').tobytes())
            rss+=float(r@r)
            chi+=float((r/w)@(r/w))
            dx=float(y.mean())-mean
            tss+=float(y.var())*len(y)+dx**2*used*len(y)/(used+len(y))
            mean+=dx*len(y)/(used+len(y))
            matrix=J/w[:,None]
            factor=np.linalg.qr(np.vstack((factor,matrix)),mode="r")
            for j,vals in enumerate(zip(row.astype(int).tolist(),x.tolist(),y.tolist(),w.tolist() if weighted else itertools.repeat(None),v.tolist(),r.tolist())):
                wr.writerow(vals)
                if (used+j)%math.ceil(n/1600)==0 or used+j==n-1:points.append(vals)
            used+=len(y)
    if np.linalg.matrix_rank(factor)<d or np.linalg.cond(factor)>1e7:raise ValueError('Singular or ill-conditioned fit')
    inverse=np.linalg.solve(factor,np.eye(d))
    cov=(inverse@inverse.T)*(1 if weighted else rss/(n-d))
    return dict(normalization=('x / (1 '+q['units'][0]+')' if model in ('exponential','power') else None),conditionNumber=float(np.linalg.cond(factor)),parameters=p.tolist(),covariance=cov.tolist(),uncertainty=np.sqrt(cov.diagonal()).tolist(),n=n,total=total,dof=n-d,rmse=math.sqrt(rss/n),r2=1-rss/tss if tss else None,chi2=chi if weighted else None,reducedChi2=chi/(n-d) if weighted else None,selectionDigest=selected.hexdigest(),algorithm='curve_fit' if small else 'block-QR',points=points)

def comparison(p):
    import bisect
    q=p['query']
    con=sqlite3.connect(p['db'])
    con.execute('pragma temp_store=file')
    con.execute('pragma cache_size=-16384')
    con.execute('pragma journal_mode=OFF')
    if p['action']=='differences':
        cur=con.execute('select * from diff order by rowid limit ? offset ?',(-1 if p.get('out') else 100,q.get('offset',0)))
        if p.get('out'):
            with open(p['out'],'x',newline='',encoding='utf-8-sig') as f:
                w=csv.writer(f)
                w.writerow([c[0] for c in cur.description])
                for row in cur:
                    w.writerow(["'"+v if q.get("safe",True) and isinstance(v,str) and re.match(r"^[\s]*[=+@-]",v) else v for v in row])
            return True
        return [dict(zip([c[0] for c in cur.description],row)) for row in cur]
    keys=q.get('keys',[])
    time=q.get('time')
    if not keys and not time: raise ValueError('Select a key')
    reuse=bool(time and q.get('reuse'))
    tol=float(q.get('seconds',0))
    atol,rtol=float(q.get('atol',0)),float(q.get('rtol',0))
    if not all(math.isfinite(n) and n>=0 for n in (tol,atol,rtol)):raise ValueError('Invalid tolerance')
    cols=[d['columns'] for d in p['sides']]
    ids=[[c['id'] for c in cs] for cs in cols]
    def pos(i,name):return ids[i].index(name)
    def col(i,name):return cols[i][pos(i,name)]
    def factor(a,b):
        if a==b:return 1,0
        import pint
        u=pint.UnitRegistry()
        def cv(x):return float(u.Quantity(x,b).to(a).magnitude)
        return cv(1)-cv(0),cv(0)
    def stamp(s,side):
        if s is None:return None
        if isinstance(s,str):
            if re.search(r'[.,]\d{7}',s):raise ValueError('Time resolution exceeds microseconds')
            d=datetime.datetime.fromisoformat(s)
            if d.tzinfo is None:
                if side not in q.get('zones',{}):raise ValueError('UTC offset required')
                d=d.replace(tzinfo=datetime.timezone(datetime.timedelta(minutes=int(q['zones'][side]))))
            dt=d-datetime.datetime(1970,1,1,tzinfo=datetime.timezone.utc)
            return (dt.days*86400+dt.seconds)*1000000+dt.microseconds
        return round((s*scales[side]+(float(q.get('offsetSeconds',0)) if side=='b' else 0))*1e6)
    scales={}
    if time and (col(0,time[0])['type']=='datetime')!=(col(1,time[1])['type']=='datetime'):raise ValueError('Different time bases')
    mixed=any('seriesFile' in side for side in p['sides'])
    for l,r in keys:
        a,b=col(0,l),col(1,r)
        if mixed:
            sx,offset=factor(a.get('unit') or '1',b.get('unit') or '1')
            continue
        if (a['type'],a.get('unit'))!=(b['type'],b.get('unit')):raise ValueError('Key types and units must match')
    for i,side in enumerate('ab'):
        descriptor=p['sides'][i]
        if 'seriesFile' in descriptor:
            with open(descriptor['seriesFile'],encoding='utf8') as stream:
                payload=json.load(stream)
            series=[s for s in payload['series'] if s['id']==q['seriesId']]
            if len(series)!=1:raise ValueError('Unknown or duplicate series')
            xs,ys=series[0]['x'],series[0]['y']
            if len(xs)!=len(ys):raise ValueError('Series length mismatch')
            for j,axis in enumerate(('xAxis','yAxis')):
                if (payload[axis].get('unit') or '1')!=cols[i][j]['unit']:raise ValueError('Axis unit mismatch')
            con.execute("attach database '' as src"+side)
            con.execute('create table src'+side+'.t(c0 real,c1 real)')
            con.executemany('insert into src'+side+'.t values(?,?)',zip(xs,ys))
        else:
            con.execute('attach database ? as src'+side,(descriptor['db'],))
        con.execute('create table '+side+'(id integer primary key,k text,t integer)')
        ki=[pos(i,k[i]) for k in keys]
        ti=pos(i,time[i]) if time else None
        if time and cols[i][ti]['type']!='datetime':
            column=cols[i][ti]
            if column['type'] not in ('number','integer') or not column.get('unit'):
                raise ValueError('Numeric time column requires a time unit: '+column['id'])
            scales[side]=factor('s',column['unit'])[0]
        fields=ki+([ti] if time else [])
        def entries():
            for row in con.execute('select rowid,'+','.join('c'+str(j) for j in fields)+' from src'+side+'.t'):
                if mixed:
                    value=row[1]
                    if value is not None:
                        value=float(value) if i==0 else value*sx+offset
                        if not math.isfinite(value):raise ValueError('Invalid X')
                        value=value or 0.0
                    yield row[0],json.dumps(value) if value is not None else None,0
                    continue
                yield row[0],json.dumps(row[1:len(ki)+1]) if None not in row[1:] else None,stamp(row[-1],side) if time else 0
        con.executemany('insert into '+side+' values(?,?,?)',entries())
        con.execute('create index keys'+side+' on '+side+'(k,t)')
    con.execute('create table diff(aRow,bRow,key,columnA,columnB,valueA,valueB,convertedB,delta,status,seconds)')
    con.execute('create table used(id integer primary key)')
    counts={}
    def inc(s):counts[s]=counts.get(s,0)+1
    def diff(a,b,k,status,dt=None,values=(None,)*6):
        inc(status)
        con.execute('insert into diff values(?,?,?,?,?,?,?,?,?,?,?)',(a,b,k,*values,status,dt))
    def near(side,k,t):
        matches=[]
        for op,order in [('>=','asc'),('<','desc')]:
            matches+=con.execute('select id,t from '+side+' where k=? and t '+op+' ? order by t '+order+' limit 2',(k,t)).fetchall()
        if not matches:return []
        d=min(abs(t-v) for _,v in matches)
        return [(j,v) for j,v in matches if abs(t-v)==d and d<=round(tol*1e6)]
    pairs=[]
    mapping=q.get('columns') or [[x,x] for x in ids[0] if x in ids[1]]
    for l,r in mapping:
        if [l,r] in keys or [l,r]==time:continue
        a,b=col(0,l),col(1,r)
        numeric=all(c['type'] in ('number','integer') for c in (a,b))
        try:
            cv=factor(a.get('unit') or '1',b.get('unit') or '1') if numeric else (1,0) if a['type']==b['type'] else None
        except Exception:cv=None
        if mixed and not cv:raise ValueError('Incompatible Y units')
        pairs.append((pos(0,l),pos(1,r),l,r,numeric,cv))
    manual=q.get('manual',{})
    if manual and not time:raise ValueError('Overrides require time mode')
    reserved=set()
    for a,b in manual.items():
        item=con.execute('select a.k,a.t,b.k,b.t from a,b where a.id=? and b.id=?',(int(a),b)).fetchone()
        if not item or None in item or item[0]!=item[2] or abs(item[1]-item[3])>round(tol*1e6) or (not reuse and b in reserved):raise ValueError('Invalid manual pair')
        reserved.add(b)
    for a,k,t in con.execute('select id,k,t from a order by id'):
        if a%65536==0:print(a,file=sys.stderr,flush=True)
        if k is None:diff(a,None,k,'missingKeyA');continue
        options=near('b',k,t)
        if str(a) in manual:
            b=manual[str(a)]
            v=con.execute('select t from b where id=?',(b,)).fetchone()[0]
        elif not options:diff(a,None,k,'removed');continue
        else:
            b,v=options[0]
            if len(options)>1 or (not reuse and (b in reserved or near('a',k,v)!=[(a,t)])):
                diff(a,b,k,'conflictA',(v-t)/1e6);continue
        con.execute('insert or ignore into used values(?)',(b,))
        inc('matched')
        x=con.execute('select * from srca.t where rowid=?',(a,)).fetchone()
        y=con.execute('select * from srcb.t where rowid=?',(b,)).fetchone()
        changed=False
        for i,j,l,r,num,cv in pairs:
            left,right=x[i],y[j]
            z=delta=None
            if left is None and right is None:inc('bothMissing');continue
            if left is None or right is None:status='missingA' if left is None else 'missingB'
            elif not cv:status='incompatible'
            elif num:
                z=right*cv[0]+cv[1]
                delta=z-left
                if delta==0:continue
                status='withinTolerance' if abs(delta)<=atol+rtol*max(abs(z),abs(left)) else 'changed'
            elif left==right:continue
            else:status='changed'
            diff(a,b,k,status,(v-t)/1e6,(l,r,left,right,z,delta))
            changed=True
        if changed:inc('changedRows')
    for b,k,v in con.execute('select id,k,t from b where not exists(select 1 from used where used.id=b.id) order by id'):
        diff(None,b,k,'missingKeyB' if k is None else 'conflictB' if near('a',k,v) else 'added')
    for side in ('a','b','used','diff'):counts[side]=con.execute('select count(*) from '+side).fetchone()[0]
    con.commit()
    return counts

def main(p):
    if p['action'] in ('compare','differences'):return comparison(p)
    a=p['action']
    if a=='preview':return preview(p['file'],p['options'])
    db=p['db']
    cols=p['columns']
    if not os.path.exists(db): index(p['file'],db,cols,p['options'])
    con=connect(db)
    if a=='index':return con.execute('select n from info').fetchone()[0]
    return query(con,cols,p['query'],a,p.get('out'))

if __name__=='__main__':
    try:print(json.dumps(main(json.load(sys.stdin)),allow_nan=False,default=float))
    except Exception as e:
        print(json.dumps({'error':str(e)[:500]}))
