// Config establishes the parent origin. Sync envelopes can be relayed between panes.
// Formatting and private binding names are removed from the injected copy.
const script = String.raw`
(()=>{
  const $mark='__REMIO_STAGE_PROBE__';
  if(parent===window||window[$mark])return;
  window[$mark]=1;
  let $origin,$navigation,$interaction,$pin,$detect,$replay,$drag,$scan,$last;
  const $doc=document,$root=$doc.documentElement,$scheme=$root.style.colorScheme,$body=$doc.body,$raf=()=>requestAnimationFrame($step);
  const $send=(type,fields)=>$origin&&parent.postMessage({stage:1,type,...fields},$origin);
  const $sync=(kind,fields)=>!$replay&&$send('sync',{kind,...fields});
  const $listen=(s,f,p='')=>s.split(' ').map(t=>addEventListener(p+t,e=>f(e,t),1));
  const $secret=/^(file|hidden),|passw|secret|token|api.?key|bearer|one-time-code|sk-|[\w-]{32}/i;
  const $safe=e=>!$secret.test([e.type,e.name,e.id,e.autocomplete]);
  const $selector=(e,p=e.parentElement)=>p?$selector(p)+'>:nth-child('+([...p.children].indexOf(e)+1)+')':':root';
  const $path=()=>location.pathname+location.hash.split('?')[0];
  const $route=p=>/^\/(?![/\\]|.*(%[0-7]|#(?!\/)))[^?]*$/.test(p)&&!$secret.test(p);
  const $nav=(kind,path=$path())=>$navigation&&$route(path)&&$sync(kind,{path});
  const $wrap=(o,k,f,b,n=o[k])=>o[k]=function(...a){b&&f(this);const r=n.apply(this,a);return b?r:f(r)};
  for(const k of ['pushState','replaceState'])$wrap(history,k,r=>($nav(k),r));
  $listen('popstate hashchange',()=>$nav('replaceState'));

  const $xy=()=>scrollX+','+scrollY;
  $listen('scroll click input change',(ev,k)=>{
    if(k==='click'&&$pin)return $cancel(ev);
    if(k==='scroll'){
      $overflow();
      if($interaction&&ev.target===$doc&&$last!==$xy()){$last=0;$sync(k,{x:scrollX,y:scrollY})}
    }else if(ev.isTrusted&&$interaction){
      const e=ev.target,{value,checked}=e;
      if($safe(e)&&(k==='click'||typeof value==='string'&&!$secret.test(value)))
        $sync(k,{cssSelector:$selector(e),value:k==='click'?void 0:value,checked});
    }
  });

  let $until=0;
  const $error=(kind,status)=>{if(!(status<400)&&$origin&&Date.now()>=$until){$until=Date.now()+500;$send('error',{kind,status})}};
  $wrap(console,'error',r=>($error('console'),r));
  $listen('error unhandledrejection',e=>$error(e.type));
  $wrap(window,'fetch',p=>p.then(r=>($error('fetch',r.status),r)));
  $wrap(XMLHttpRequest.prototype,'send',x=>x.addEventListener('loadend',()=>$error('xhr',x.status),{once:1}),1);

  const $pins=$doc.createElement('div'),$out=$pins.cloneNode();
  const $box=(p,b,c)=>p.style.cssText=b?'position:fixed;pointer-events:none;z-index:9999999;outline:2px solid '+c+';left:'+b.x+'px;top:'+b.y+'px;width:'+b.width+'px;height:'+b.height+'px':'display:none';
  const $bounds=e=>e.getBoundingClientRect();
  function $step(){
    for(let i=64;$detect&&i--;){
      const e=$scan.nextNode(),b=e&&$bounds(e);
      if(!b||b.right>$root.clientWidth){$box($out,b,'red');$scan=0;return}
    }
    $scan=$detect&&($raf(),$scan);
  }
  function $overflow(){
    if($detect&&!$scan&&$body){$scan=$doc.createTreeWalker($body,1);$raf()}
  }
  if($body)new MutationObserver($overflow).observe($body,{attributes:1,childList:1,subtree:1});
  $listen('resize load',$overflow);
  const $cancel=e=>{e.preventDefault();e.stopImmediatePropagation()};
  $listen('down move up cancel',(e,k)=>{
    if(!$pin)return;
    const {target:t,clientX:x,clientY:y}=e,a=$drag;
    if(k==='cancel'){$drag=0;return $box($pins)}
    const r=a?{x:Math.min(a.clientX,x),y:Math.min(a.clientY,y),width:Math.abs(a.clientX-x),height:Math.abs(a.clientY-y)}:$bounds(t);
    if(k==='move')return $box($pins,r,'cyan');
    $cancel(e);
    $drag=k==='down'?e:0;
    if($drag||!a)return;
    $box($pins);
    const n=a.target,{color,fontSize}=getComputedStyle(n),text=($safe(n)&&n.innerText||'').slice(0,200);
    const s=n[Object.keys(n).find(k=>k.startsWith('__reactFiber$'))]?._debugSource;
    const f=s?.fileName?.split(/[/\\]/).pop();
    $send('pin',{bbox:r.width+r.height>4?r:$bounds(n).toJSON(),cssSelector:$selector(n),elementText:$secret.test(text)?'':text,
      computedStyles:{color,fontSize},
      sourceHint:f&&!$secret.test(f)?[f,s.lineNumber,s.columnNumber].join(':'):void 0});
  },'pointer');

  $listen('message',e=>{
    const m=e.data,o=e.origin;
    if(e.source!==parent||m?.stage!==1||($origin?$origin!==o:!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1])(:\d+)?$/.test(o)))return;
    if(m.type==='config'){
      if(!$origin)$root.append($out,$pins);
      $origin=o;({syncNavigation:$navigation,syncInteraction:$interaction,pin:$pin,overflow:$detect}=m);
      $root.style.colorScheme=/^(dark|light)$/.test(m.colorScheme)?m.colorScheme:$scheme;
      if(!$pin)$box($pins,$drag=0);
      if(!$detect)$box($out);$overflow();
    }
    if(!$origin||m.type!=='sync')return;
    const {kind:k,path:p,cssSelector:s,x,y,value,checked}=m;
    $replay=true;
    try{
      if($navigation&&/^(push|replace)State$/.test(k)&&$route(p)&&p!==$path()){history[k](0,'',p);dispatchEvent(new PopStateEvent('popstate'))}
      if(!$interaction)return;
      if(k==='scroll'){
        scrollTo({left:x,top:y,behavior:'instant'});return $last=$xy()
      }
      const n=$doc.querySelector(s);if(!n||!$safe(n))return;
      if(k==='click')return n.click?.();
      if(/^(input|change)$/.test(k)&&!$secret.test(value)&&'value'in n){
        n.value=value;
        if('checked'in n)n.checked=checked;
        n.dispatchEvent(new Event(k,{bubbles:1}));
      }
    }catch{}finally{$replay=false}
  });
})();`;

const bindings = new Map<string, string>();
// Keep these names available for the $-prefixed bindings above.
const shortNames = "ABCDEFGHIJKLMNOPQRSTUVWXYZdghjlquvwz";
export const STAGE_PROBE = script.trim()
  .replace(/^ +/gm, "")
  .replace(/\s*([;{},])\s*/g, "$1")
  .replace(/\$[a-zA-Z]+/g, (name) => {
    if (!bindings.has(name)) bindings.set(name, shortNames[bindings.size] ?? `$${bindings.size.toString(36)}`);
    return bindings.get(name)!;
  });
