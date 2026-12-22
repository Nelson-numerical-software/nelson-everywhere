import{S as e,it as t,x as n}from"../app.js?build=de029d634adf";function r(){return globalThis.navigator?.gpu??null}var i=`
struct Uniforms {
  model: mat4x4<f32>,
  projection: mat4x4<f32>,
  lineColor: vec4<f32>,
  viewportLine: vec4<f32>,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
`,a=`${i}
@vertex
fn vs_main(@location(0) position: vec3<f32>) -> @builtin(position) vec4<f32> {
  var clip = u.projection * u.model * vec4<f32>(position, 1.0);
  clip.z = (clip.z + clip.w) * 0.5;
  return clip;
}
@fragment
fn fs_main() -> @location(0) vec4<f32> {
  return vec4<f32>(0.0);
}
`,o=`${i}
struct VSOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
};
@vertex
fn vs_main(@location(0) position: vec3<f32>, @location(1) vertexColor: vec4<f32>) -> VSOut {
  var out: VSOut;
  var clip = u.projection * u.model * vec4<f32>(position, 1.0);
  clip.z = (clip.z + clip.w) * 0.5;
  out.position = clip;
  out.color = vertexColor;
  return out;
}
@fragment
fn fs_main(in: VSOut) -> @location(0) vec4<f32> {
  return in.color;
}
`,s=`${i}
struct VSOut {
  @builtin(position) position: vec4<f32>,
  @location(0) edge: f32,
};
@vertex
fn vs_main(
  @location(0) startPosition: vec3<f32>,
  @location(1) endPosition: vec3<f32>,
  @location(2) corner: vec2<f32>
) -> VSOut {
  let viewportSize = u.viewportLine.xy;
  let lineWidth = u.viewportLine.z;
  let startClip = u.projection * u.model * vec4<f32>(startPosition, 1.0);
  let endClip = u.projection * u.model * vec4<f32>(endPosition, 1.0);
  var clip = select(startClip, endClip, corner.x > 0.5);
  let deltaPixels = (endClip.xy / endClip.w - startClip.xy / startClip.w) * viewportSize * 0.5;
  let lengthPixels = max(length(deltaPixels), 0.0001);
  let normalPixels = vec2<f32>(-deltaPixels.y, deltaPixels.x) / lengthPixels;
  let halfWidth = max(0.25, lineWidth * 0.5);
  let extent = halfWidth + 0.75;
  let offsetXy = clip.xy + normalPixels * corner.y * extent * 2.0 / viewportSize * clip.w;
  var depth = clip.z - 0.00002 * clip.w;
  depth = (depth + clip.w) * 0.5;
  var out: VSOut;
  out.position = vec4<f32>(offsetXy, depth, clip.w);
  out.edge = corner.y;
  return out;
}
@fragment
fn fs_main(in: VSOut) -> @location(0) vec4<f32> {
  let lineWidth = u.viewportLine.z;
  let halfWidth = max(0.25, lineWidth * 0.5);
  let core = halfWidth / (halfWidth + 0.75);
  let coverage = 1.0 - smoothstep(core, 1.0, abs(in.edge));
  return vec4<f32>(u.lineColor.rgb, u.lineColor.a * coverage);
}
`,c=new Float32Array([0,-1,1,-1,0,1,0,1,1,-1,1,1]),l=256,u=l/4,d={color:{srcFactor:`src-alpha`,dstFactor:`one-minus-src-alpha`,operation:`add`},alpha:{srcFactor:`one`,dstFactor:`one-minus-src-alpha`,operation:`add`}},f=e=>e+3&-4;function p(e){return e instanceof Float32Array?e:new Float32Array(e??[])}var m=class{constructor(e,n,r,i,a,o,s,c){t(this,`canvas`,void 0),t(this,`device`,void 0),t(this,`context`,void 0),t(this,`bindGroupLayout`,void 0),t(this,`cornerBuffer`,void 0),t(this,`depthPipeline`,void 0),t(this,`fillPipeline`,void 0),t(this,`linePipeline`,void 0),t(this,`backend`,`webgpu`),t(this,`meshes`,new Map),t(this,`activeMeshIds`,new Set),t(this,`depthTexture`,null),t(this,`depthWidth`,0),t(this,`depthHeight`,0),t(this,`uniformBuffer`,null),t(this,`uniformBindGroup`,null),t(this,`uniformCapacity`,0),t(this,`lost`,!1),this.canvas=e,this.device=n,this.context=r,this.bindGroupLayout=i,this.cornerBuffer=a,this.depthPipeline=o,this.fillPipeline=s,this.linePipeline=c,this.device.lost.then(e=>{this.lost=!0})}createBuffer(e,t){let n=f(e.byteLength),r=this.device.createBuffer({size:n,usage:t|GPUBufferUsage.COPY_DST});return this.device.queue.writeBuffer(r,0,e),r}ensureDepthTexture(e,t){return this.depthTexture&&this.depthWidth===e&&this.depthHeight===t||(this.depthTexture?.destroy(),this.depthTexture=this.device.createTexture({size:{width:e,height:t},format:`depth24plus`,usage:GPUTextureUsage.RENDER_ATTACHMENT}),this.depthWidth=e,this.depthHeight=t),this.depthTexture.createView()}ensureUniformBuffer(e){let t=Math.max(1,e);this.uniformBuffer&&this.uniformCapacity>=t||(this.uniformBuffer?.destroy(),this.uniformCapacity=t,this.uniformBuffer=this.device.createBuffer({size:t*l,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST}),this.uniformBindGroup=this.device.createBindGroup({layout:this.bindGroupLayout,entries:[{binding:0,resource:{buffer:this.uniformBuffer,offset:0,size:l}}]}))}resource(e){let t=this.meshes.get(e.id);if(t?.revision===e.revision)return t;if(t?.vertices.destroy(),t?.colors?.destroy(),t?.triangles?.destroy(),t?.lineEndpoints?.destroy(),!e.positions||!e.triangleIndices||!e.lineIndices)throw Error(`WebGPU mesh geometry unavailable`);let r=p(e.positions),i=e.triangleIndices instanceof Uint16Array||e.triangleIndices instanceof Uint32Array?e.triangleIndices:e.triangleIndexType===`uint16`?new Uint16Array(e.triangleIndices):new Uint32Array(e.triangleIndices),a=n(r,e.lineIndices),o={revision:e.revision,vertices:this.createBuffer(r,GPUBufferUsage.VERTEX),triangles:i.length>0?this.createBuffer(i,GPUBufferUsage.INDEX):void 0,lineEndpoints:a.length>0?this.createBuffer(a,GPUBufferUsage.VERTEX):void 0,triangleIndexFormat:i instanceof Uint16Array?`uint16`:`uint32`,triangleCount:i.length,lineSegmentCount:a.length/6};return e.drawFaces&&e.vertexColors&&(o.colors=this.createBuffer(p(e.vertexColors),GPUBufferUsage.VERTEX)),this.meshes.set(e.id,o),o}writeUniforms(e,t){let n=new Float32Array(Math.max(1,e.length)*u);for(let r=0;r<e.length;r++){let i=e[r],a=r*u;n.set(i.model,a),n.set(i.projection,a+16),n.set(i.lineColor,a+32),n[a+36]=i.viewport[2]*t,n[a+37]=i.viewport[3]*t,n[a+38]=i.lineWidth*t}return n}meshViewport(e,t,n){let[r,i,a,o]=e.viewport,s=Math.max(1,Math.round(a*n)),c=Math.max(1,Math.round(o*n)),l=Math.max(0,t-Math.round((i+o)*n));return[Math.round(r*n),l,s,c]}render(t,n,r,i){if(this.lost)throw Error(`WebGPU device lost`);let a=Math.max(1,Math.round(n*i)),o=Math.max(1,Math.round(r*i));this.canvas.width!==a&&(this.canvas.width=a),this.canvas.height!==o&&(this.canvas.height=o),this.activeMeshIds.clear();let s=t.map(e=>(this.activeMeshIds.add(e.id),this.resource(e)));for(let[e,t]of this.meshes)this.activeMeshIds.has(e)||(t.vertices.destroy(),t.colors?.destroy(),t.triangles?.destroy(),t.lineEndpoints?.destroy(),this.meshes.delete(e));this.ensureUniformBuffer(t.length);let c=this.uniformBuffer,u=this.uniformBindGroup;if(!c||!u)throw Error(`WebGPU uniforms unavailable`);this.device.queue.writeBuffer(c,0,this.writeUniforms(t,i));let d=this.ensureDepthTexture(a,o),f=this.device.createCommandEncoder(),p=f.beginRenderPass({colorAttachments:[{view:this.context.getCurrentTexture().createView(),clearValue:{r:0,g:0,b:0,a:0},loadOp:`clear`,storeOp:`store`}],depthStencilAttachment:{view:d,depthClearValue:1,depthLoadOp:`clear`,depthStoreOp:`store`}}),m=e=>{let[t,n,r,a]=this.meshViewport(e,o,i);p.setViewport(t,n,r,a,0,1)};if(e(t)){p.setPipeline(this.depthPipeline);for(let e=0;e<t.length;e++){let n=t[e],r=s[e];!n.drawFaces&&r.triangles&&r.triangleCount!==0&&(m(n),p.setBindGroup(0,u,[e*l]),p.setVertexBuffer(0,r.vertices),p.setIndexBuffer(r.triangles,r.triangleIndexFormat),p.drawIndexed(r.triangleCount))}}p.setPipeline(this.fillPipeline);for(let e=0;e<t.length;e++){let n=t[e],r=s[e];n.drawFaces&&r.triangles&&r.colors&&(m(n),p.setBindGroup(0,u,[e*l]),p.setVertexBuffer(0,r.vertices),p.setVertexBuffer(1,r.colors),p.setIndexBuffer(r.triangles,r.triangleIndexFormat),p.drawIndexed(r.triangleCount))}p.setPipeline(this.linePipeline);for(let e=0;e<t.length;e++){let n=t[e],r=s[e];r.lineEndpoints&&r.lineSegmentCount!==0&&(m(n),p.setBindGroup(0,u,[e*l]),p.setVertexBuffer(0,r.lineEndpoints),p.setVertexBuffer(1,this.cornerBuffer),p.draw(6,r.lineSegmentCount))}p.end(),this.device.queue.submit([f.finish()])}destroy(){for(let e of this.meshes.values())e.vertices.destroy(),e.colors?.destroy(),e.triangles?.destroy(),e.lineEndpoints?.destroy();this.meshes.clear(),this.activeMeshIds.clear(),this.cornerBuffer.destroy(),this.uniformBuffer?.destroy(),this.depthTexture?.destroy(),this.uniformBuffer=null,this.uniformBindGroup=null,this.depthTexture=null,this.lost||this.device.destroy()}};function h(e,t){let n=e.createBindGroupLayout({entries:[{binding:0,visibility:GPUShaderStage.VERTEX|GPUShaderStage.FRAGMENT,buffer:{type:`uniform`,hasDynamicOffset:!0,minBindingSize:l}}]}),r=e.createPipelineLayout({bindGroupLayouts:[n]}),i={arrayStride:12,attributes:[{shaderLocation:0,offset:0,format:`float32x3`}]},c={arrayStride:16,attributes:[{shaderLocation:1,offset:0,format:`float32x4`}]},u={arrayStride:24,stepMode:`instance`,attributes:[{shaderLocation:0,offset:0,format:`float32x3`},{shaderLocation:1,offset:12,format:`float32x3`}]},f={arrayStride:8,attributes:[{shaderLocation:2,offset:0,format:`float32x2`}]},p=e.createShaderModule({code:a}),m=e.createShaderModule({code:o}),h=e.createShaderModule({code:s});return{bindGroupLayout:n,depthPipeline:e.createRenderPipeline({layout:r,vertex:{module:p,entryPoint:`vs_main`,buffers:[i]},fragment:{module:p,entryPoint:`fs_main`,targets:[{format:t,writeMask:0}]},primitive:{topology:`triangle-list`},depthStencil:{format:`depth24plus`,depthWriteEnabled:!0,depthCompare:`less-equal`,depthBias:1,depthBiasSlopeScale:1}}),fillPipeline:e.createRenderPipeline({layout:r,vertex:{module:m,entryPoint:`vs_main`,buffers:[i,c]},fragment:{module:m,entryPoint:`fs_main`,targets:[{format:t,blend:d}]},primitive:{topology:`triangle-list`},depthStencil:{format:`depth24plus`,depthWriteEnabled:!0,depthCompare:`less-equal`,depthBias:1,depthBiasSlopeScale:1}}),linePipeline:e.createRenderPipeline({layout:r,vertex:{module:h,entryPoint:`vs_main`,buffers:[u,f]},fragment:{module:h,entryPoint:`fs_main`,targets:[{format:t,blend:d}]},primitive:{topology:`triangle-list`},depthStencil:{format:`depth24plus`,depthWriteEnabled:!1,depthCompare:`less-equal`}})}}async function g(e){let t=r();if(!t)return null;try{let n=await t.requestAdapter({powerPreference:`high-performance`});if(!n)return null;let r=await n.requestDevice(),i=e.getContext(`webgpu`);if(!i)return r.destroy(),null;let a=t.getPreferredCanvasFormat();i.configure({device:r,format:a,alphaMode:`premultiplied`});let{bindGroupLayout:o,depthPipeline:s,fillPipeline:l,linePipeline:u}=h(r,a),d=r.createBuffer({size:c.byteLength,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST});return r.queue.writeBuffer(d,0,c),new m(e,r,i,o,d,s,l,u)}catch{return null}}export{g as tryCreateWebGpuRenderer};