export const HTML_RENDER_FIT_MESSAGE_TYPE = "t3-html-render-fit";

export interface HtmlRenderFit {
  /** Below 1 when a page wider than the frame was scaled down to fit it. */
  readonly scale: number;
  /** The fitted page's height; only meaningful while scaled. */
  readonly height: number;
  readonly x: boolean;
  readonly y: boolean;
}

// CSS zoom scales layout and scroll extents together. A page that still overflows at the
// minimum scale can scroll horizontally without exposing the original, unscaled width.
export const HTML_RENDER_FIT_SCRIPT = `(function(){
var d=document.documentElement,last="",timer,reset;
function fit(){
  if(reset){reset();reset=null}
  var b=document.body;if(!b)return;
  var cs=getComputedStyle(d);
  var pl=parseFloat(cs.paddingLeft)||0,pr=parseFloat(cs.paddingRight)||0;
  var pt=parseFloat(cs.paddingTop)||0,pb=parseFloat(cs.paddingBottom)||0;
  var avail=d.clientWidth-pl-pr,natural=Math.max(b.scrollWidth,d.scrollWidth-pl-pr),s=1;
  if(avail>0&&natural>avail+1){
    s=Math.max(0.25,avail/natural);
    var width=b.style.width,zoom=b.style.zoom,overflowX=d.style.overflowX;
    reset=function(){
      b.style.width=width;
      b.style.zoom=zoom;
      d.style.overflowX=overflowX;
    };
    b.style.width=natural+"px";
    b.style.zoom=String(s);
    d.style.overflowX="auto";
  }
  var height=s<1?Math.ceil(b.getBoundingClientRect().height+pt+pb):0;
  var x=(s<1?d.scrollWidth:Math.max(d.scrollWidth,b.scrollWidth))>innerWidth+1;
  var y=(s<1?d.scrollHeight:Math.max(d.scrollHeight,b.scrollHeight))>innerHeight+1;
  var key=[s.toFixed(3),height,x,y].join();
  if(key===last)return;
  last=key;
  window.ReactNativeWebView.postMessage(JSON.stringify({type:${JSON.stringify(HTML_RENDER_FIT_MESSAGE_TYPE)},scale:s,height:height,x:x,y:y}));
}
function later(){clearTimeout(timer);timer=setTimeout(fit,60)}
fit();
addEventListener("load",later);
addEventListener("resize",later);
if(document.fonts&&document.fonts.ready)document.fonts.ready.then(later);
setTimeout(fit,400);
})();true;`;

export function readHtmlRenderFitMessage(data: string): HtmlRenderFit | null {
  try {
    const message: unknown = JSON.parse(data);
    if (typeof message !== "object" || message === null) return null;
    const fit = message as Record<string, unknown>;
    return fit.type === HTML_RENDER_FIT_MESSAGE_TYPE &&
      typeof fit.scale === "number" &&
      typeof fit.height === "number" &&
      typeof fit.x === "boolean" &&
      typeof fit.y === "boolean"
      ? { scale: fit.scale, height: fit.height, x: fit.x, y: fit.y }
      : null;
  } catch {
    return null;
  }
}
