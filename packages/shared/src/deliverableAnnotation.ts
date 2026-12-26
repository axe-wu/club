/**
 * Lets a viewer mark up an agent's HTML deliverable from outside its sandboxed, opaque-origin
 * frame. The script stays inert until the parent frame starts a session, then reports the
 * element clicked or the region dragged, and draws the numbered marks the parent sends back.
 */

const START_METHOD = "t3/deliverable-annotation/start";
const STOP_METHOD = "t3/deliverable-annotation/stop";
const MARKS_METHOD = "t3/deliverable-annotation/marks";
const TARGET_METHOD = "t3/notifications/deliverable-annotation-target";

export type DeliverableAnnotationMode = "element" | "region";

export interface DeliverableAnnotationRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DeliverableAnnotationElement {
  readonly tagName: string;
  readonly selector: string;
  readonly text: string;
  readonly html: string;
  readonly rect: DeliverableAnnotationRect;
}

export interface DeliverableAnnotationTarget {
  readonly kind: DeliverableAnnotationMode;
  /** Document coordinates, so a mark stays on its content while the page scrolls. */
  readonly rect: DeliverableAnnotationRect;
  readonly elements: ReadonlyArray<DeliverableAnnotationElement>;
}

export interface DeliverableAnnotationMark {
  readonly label: string;
  readonly rect: DeliverableAnnotationRect;
}

const SCRIPT_BODY = `(function(){var p=window.parent;if(p===window||window.__t3DeliverableAnnotation)return;window.__t3DeliverableAnnotation=1;
var A="data-t3-annotation",C="#2563eb",mode=null,root=null,hover=null,box=null,drag=null;
function tint(p){return "color-mix(in srgb,"+C+" "+p+"%,transparent)"}
function tone(q){if(q&&typeof q.color==="string"&&/^[#\\w(),.%\\s-]{1,80}$/.test(q.color))C=q.color}
function mk(t,s){var e=document.createElement(t);e.setAttribute(A,"");e.style.cssText=s;return e}
function layer(){if(!root||!root.isConnected){root=mk("div","position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483646;pointer-events:none");document.documentElement.appendChild(root)}return root}
function grow(r,d){return{x:r.x-d,y:r.y-d,width:r.width+2*d,height:r.height+2*d}}
var F="system-ui,-apple-system,sans-serif";
function place(e,r){e.style.left=r.x+"px";e.style.top=r.y+"px";e.style.width=r.width+"px";e.style.height=r.height+"px"}
function docRect(n){var r=n.getBoundingClientRect();return{x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height}}
function esc(v){return window.CSS&&CSS.escape?CSS.escape(v):v.replace(/[^\\w-]/g,"\\\\$&")}
function sel(n){var parts=[];while(n&&n.nodeType===1&&n!==document.documentElement&&parts.length<6){var s=n.tagName.toLowerCase();if(n.id){parts.unshift(s+"#"+esc(n.id));break}var i=1,x=n;while((x=x.previousElementSibling))if(x.tagName===n.tagName)i++;parts.unshift(s+":nth-of-type("+i+")");n=n.parentElement}return parts.join(" > ")}
function info(n){return{tagName:n.tagName.toLowerCase(),selector:sel(n),text:String(n.innerText||n.textContent||"").replace(/\\s+/g," ").trim().slice(0,400),html:String(n.outerHTML||"").slice(0,2000),rect:docRect(n)}}
function pick(e){var t=e.target;return t&&t.nodeType===1&&!t.hasAttribute(A)&&t!==document.documentElement&&t!==document.body?t:null}
function post(params){p.postMessage({jsonrpc:"2.0",method:${JSON.stringify(TARGET_METHOD)},params:params},"*")}
function clearTransient(){if(hover)hover.remove();if(box)box.remove();hover=box=drag=null}
function inside(r){var out=[],all=document.body?document.body.getElementsByTagName("*"):[];for(var i=0;i<all.length&&i<4000&&out.length<4;i++){var n=all[i];if(n.hasAttribute(A))continue;var q=docRect(n);if(q.width<4||q.height<4)continue;if(q.x>=r.x-2&&q.y>=r.y-2&&q.x+q.width<=r.x+r.width+2&&q.y+q.height<=r.y+r.height+2){var dup=false;for(var j=0;j<out.length;j++)if(out[j].contains(n)){dup=true;break}if(!dup)out.push(n)}}
if(out.length===0){var c=document.elementFromPoint(r.x-scrollX+r.width/2,r.y-scrollY+r.height/2);if(c&&!c.hasAttribute(A))out.push(c)}return out.map(info)}
function stop(e){e.preventDefault();e.stopPropagation()}
function dragRect(e){return{x:Math.min(drag.x,e.pageX),y:Math.min(drag.y,e.pageY),width:Math.abs(e.pageX-drag.x),height:Math.abs(e.pageY-drag.y)}}
// A click picks the element under it; a drag past a few pixels marks a region instead.
addEventListener("pointermove",function(e){if(!mode)return;if(drag){if(!box&&Math.abs(e.pageX-drag.x)+Math.abs(e.pageY-drag.y)>6){if(hover)hover.remove();box=mk("div","position:absolute;pointer-events:none;box-sizing:border-box;border:1.5px dashed "+C+";background:"+tint(8)+";border-radius:6px");layer().appendChild(box)}if(box)place(box,dragRect(e));return}var t=pick(e);if(!t){if(hover)hover.remove();return}if(!hover){hover=mk("div","position:absolute;pointer-events:none;box-sizing:border-box;border:1.5px dashed "+C+";background:"+tint(6)+";border-radius:6px");var g=mk("div","position:absolute;left:-1.5px;top:-22px;padding:2px 6px;border-radius:5px;background:"+C+";color:#fff;font:600 11px/14px ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap");hover.appendChild(g)}hover.firstChild.textContent=t.tagName.toLowerCase();place(hover,grow(docRect(t),3));layer().appendChild(hover)},true);
addEventListener("pointerdown",function(e){if(!mode)return;stop(e);drag={x:e.pageX,y:e.pageY}},true);
addEventListener("pointerup",function(e){if(!mode)return;stop(e);if(!drag)return;if(box){var r=dragRect(e);clearTransient();if(r.width>=8&&r.height>=8)post({kind:"region",rect:r,elements:inside(r)});return}clearTransient();var t=pick(e);if(t){var i=info(t);post({kind:"element",rect:i.rect,elements:[i]})}},true);
addEventListener("click",function(e){if(mode)stop(e)},true);
["mousedown","mouseup","dblclick","contextmenu","submit"].forEach(function(n){addEventListener(n,function(e){if(mode)stop(e)},true)});
addEventListener("message",function(e){var d=e.data,q=d&&d.params;if(e.source!==p||!d||d.jsonrpc!=="2.0")return;
if(d.method===${JSON.stringify(START_METHOD)}){tone(q);mode="on";clearTransient();document.documentElement.style.cursor="crosshair"}
else if(d.method===${JSON.stringify(STOP_METHOD)}){mode=null;clearTransient();document.documentElement.style.cursor=""}
else if(d.method===${JSON.stringify(MARKS_METHOD)}&&q&&Array.isArray(q.marks)){tone(q);var l=layer();Array.prototype.slice.call(l.querySelectorAll("[data-t3-mark]")).forEach(function(n){n.remove()});
q.marks.slice(0,50).forEach(function(m){if(!m||!m.rect)return;var b=mk("div","position:absolute;pointer-events:none;box-sizing:border-box;border:2px solid "+C+";background:"+tint(6)+";border-radius:8px;box-shadow:0 0 0 4px "+tint(12));b.setAttribute("data-t3-mark","");place(b,grow(m.rect,3));var n=mk("div","position:absolute;left:-12px;top:-12px;min-width:22px;height:22px;padding:0 5px;box-sizing:border-box;border-radius:11px;border:2px solid #fff;background:"+C+";color:#fff;font:600 11px/18px "+F+";text-align:center;box-shadow:0 2px 6px rgba(0,0,0,.25)");n.textContent=String(m.label).slice(0,4);b.appendChild(n);l.appendChild(b)})}});
})();`;

/** Inline it in a `<script>` element; the body contains no closing script tag. */
export const DELIVERABLE_ANNOTATION_SCRIPT_BODY = SCRIPT_BODY;

/** `color` is any CSS color, so the marks can match the app's accent. */
export function deliverableAnnotationStartMessage(color?: string) {
  return { jsonrpc: "2.0", method: START_METHOD, params: { color } } as const;
}

export function deliverableAnnotationStopMessage() {
  return { jsonrpc: "2.0", method: STOP_METHOD } as const;
}

export function deliverableAnnotationMarksMessage(
  marks: ReadonlyArray<DeliverableAnnotationMark>,
  color?: string,
) {
  return { jsonrpc: "2.0", method: MARKS_METHOD, params: { marks, color } } as const;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function readRect(value: unknown): DeliverableAnnotationRect | undefined {
  if (!isRecord(value)) return undefined;
  const { x, y, width, height } = value;
  return [x, y, width, height].every((n) => typeof n === "number" && Number.isFinite(n))
    ? { x: x as number, y: y as number, width: width as number, height: height as number }
    : undefined;
}

const clip = (value: unknown, limit: number) =>
  typeof value === "string" ? value.slice(0, limit) : "";

/** Validates a frame message; the frame runs the agent's page, so nothing in it is trusted. */
export function readDeliverableAnnotationTarget(
  data: unknown,
): DeliverableAnnotationTarget | undefined {
  if (!isRecord(data) || data.jsonrpc !== "2.0" || data.method !== TARGET_METHOD) return undefined;
  const params = data.params;
  if (!isRecord(params)) return undefined;
  const kind = params.kind;
  if (kind !== "element" && kind !== "region") return undefined;
  const rect = readRect(params.rect);
  if (!rect) return undefined;
  const elements = (Array.isArray(params.elements) ? params.elements : [])
    .slice(0, 4)
    .flatMap((raw): DeliverableAnnotationElement[] => {
      if (!isRecord(raw)) return [];
      const elementRect = readRect(raw.rect);
      const tagName = clip(raw.tagName, 64);
      if (!elementRect || !tagName) return [];
      return [
        {
          tagName,
          selector: clip(raw.selector, 500),
          text: clip(raw.text, 400),
          html: clip(raw.html, 2000),
          rect: elementRect,
        },
      ];
    });
  return { kind, rect, elements };
}
