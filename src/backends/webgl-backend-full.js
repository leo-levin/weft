// Full-featured WebGL Backend adapted from original webgl-renderer.js
import { BaseBackend } from './base-backend.js';
import { match, inst, _ } from '../utils/match.js';
import {
  NumExpr, StrExpr, MeExpr, MouseExpr,
  BinaryExpr, UnaryExpr, IfExpr, CallExpr,
  StrandAccessExpr, StrandRemapExpr, VarExpr,
  TupleExpr, IndexExpr
} from '../lang/ast-node.js';
import { compile as compileCPU } from './cpu-evaluator.js';

export class WebGLBackend extends BaseBackend {
  constructor(env, name, context) {
    super(env, name, context);

    this.canvas = env.canvas;
    this.gl = null;
    this.program = null;
    this.uniforms = {};
    this.textures = new Map();
    this.textureCounter = 0;
    this.maxTextureUnits = 8;
    this.availableTextureUnits = [];
    this.vertexBuffer = null;

    // For shader generation
    this.displayStatement = null;
    this.currentAST = null;
    this.generatingCacheShader = false; // Flag for cache shader generation context

    // Cache storage for feedback loops
    this.caches = new Map(); // instanceName -> cache info
    this.cacheFramebuffers = new Map(); // instanceName -> framebuffer
    this.cachePrograms = new Map(); // instanceName -> WebGL program for cache writes
  }

  // ===== BaseBackend Methods =====

  async compile(ast) {
    try {
      if (!this.gl) {
        if (!this.initWebGL()) {
          throw new Error('Failed to initialize WebGL context');
        }
        this.setupQuadGeometry();
      }

      const displayStmts = this.filterStatements(ast, 'DisplayStmt', 'RenderStmt');

      if (displayStmts.length === 0) {
        this.warn('No display statements found');
        return false;
      }

      // Store for shader generation
      this.displayStatement = displayStmts[0];
      this.currentAST = ast;

      // Generate and compile shaders
      const success = this.compileShaders();
      if (!success) {
        throw new Error('Shader compilation failed');
      }

      // Compile cache write shaders
      this.compileCacheShaders();

      return true;

    } catch (error) {
      this.error('WebGL compilation failed:', error);
      return false;
    }
  }

  getCompiledCode() {
    if (!this.lastCompiledFragmentShader) {
      return '// No fragment shader compiled yet';
    }
    return `// Fragment Shader (GLSL)\n\n${this.lastCompiledFragmentShader}`;
  }

  render() {
    if (!this.program) {
      this.warn('No shader program available for rendering');
      return;
    }

    this.updateVideoTextures();

    // Cache write pass: check triggers and write to cache layers if needed
    this.processCacheWrites();

    this.updateUniforms();
    this.drawFrame();
  }

  processCacheWrites() {
    if (this.caches.size === 0) return;

    const gl = this.gl;

    // For each cache, evaluate trigger and conditionally write
    for (const [instName, cacheInfo] of this.caches) {
      // Evaluate trigger expression
      const triggerValue = this.evaluateTriggerExpression(cacheInfo.triggerExpr);

      // Only write to cache if trigger is truthy (>0.5)
      if (triggerValue > 0.5) {
        this.writeCacheLayer(instName, cacheInfo);
      }
    }
  }

  evaluateTriggerExpression(triggerExpr) {
    // Simple CPU evaluation of trigger expression using environment values
    // This works for simple expressions like sin(me@time), constants, etc.
    try {
      // Create a minimal context for evaluation
      const me = {
        x: 0.5,
        y: 0.5,
        time: (this.env.frame % this.env.loop) / this.env.targetFps,
        frame: this.env.frame % this.env.loop,
        abstime: (Date.now() - this.env.startTime) / 1000,
        absframe: this.env.frame,
        width: this.env.resW,
        height: this.env.resH,
        fps: this.env.targetFps,
        loop: this.env.loop,
        bpm: this.env.bpm
      };

      // Compile and evaluate trigger expression
      const fn = compileCPU(triggerExpr, this.env);
      const value = fn(me, this.env);
      return value;
    } catch (error) {
      this.warn('Failed to evaluate cache trigger:', error);
      return 0;
    }
  }

  writeCacheLayer(instName, cacheInfo) {
    const gl = this.gl;

    // Get the cache-specific program
    const cacheProgram = this.cachePrograms.get(instName);
    if (!cacheProgram) {
      this.warn(`No cache program for ${instName}, skipping cache write`);
      return;
    }

    // Bind framebuffer to write to specific cache layer
    const currentLayer = cacheInfo.writeptr % cacheInfo.size;
    gl.bindFramebuffer(gl.FRAMEBUFFER, cacheInfo.framebuffer);

    // Attach the specific layer of the texture array to the framebuffer
    gl.framebufferTextureLayer(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      cacheInfo.texture,
      0,  // mip level
      currentLayer
    );

    // Check framebuffer completeness
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      this.error(`Framebuffer incomplete for cache write: ${status}`);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return;
    }

    // Set viewport to cache size
    gl.viewport(0, 0, cacheInfo.width, cacheInfo.height);

    // Switch to cache program
    gl.useProgram(cacheProgram);

    // Set up vertex attributes for cache program
    const positionLoc = gl.getAttribLocation(cacheProgram, 'a_position');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.enableVertexAttribArray(positionLoc);
    gl.vertexAttribPointer(positionLoc, 2, gl.FLOAT, false, 0, 0);

    // Update uniforms for cache program
    const cacheUniforms = {
      resolution: gl.getUniformLocation(cacheProgram, 'u_resolution'),
      time: gl.getUniformLocation(cacheProgram, 'u_time'),
      frame: gl.getUniformLocation(cacheProgram, 'u_frame'),
      mouse: gl.getUniformLocation(cacheProgram, 'u_mouse')
    };

    gl.uniform2f(cacheUniforms.resolution, this.env.resW, this.env.resH);
    gl.uniform1f(cacheUniforms.time, (this.env.frame % this.env.loop) / this.env.targetFps);
    gl.uniform1f(cacheUniforms.frame, this.env.frame % this.env.loop);
    gl.uniform2f(cacheUniforms.mouse, this.env.mouse.x, this.env.mouse.y);

    // Render source expression to cache layer
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // Restore main program
    gl.useProgram(this.program);

    // Re-setup attributes for main program
    const mainPositionLoc = gl.getAttribLocation(this.program, 'a_position');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.enableVertexAttribArray(mainPositionLoc);
    gl.vertexAttribPointer(mainPositionLoc, 2, gl.FLOAT, false, 0, 0);

    // Restore default framebuffer (render to screen)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);

    // Advance write pointer
    cacheInfo.writeptr = (cacheInfo.writeptr + 1) % cacheInfo.size;
    cacheInfo.filled = Math.min(cacheInfo.filled + 1, cacheInfo.size);
  }

  cleanup() {
    if (this.program) {
      this.gl.deleteProgram(this.program);
      this.program = null;
    }
    if (this.vertexBuffer) {
      this.gl.deleteBuffer(this.vertexBuffer);
      this.vertexBuffer = null;
    }
    for (const [, textureInfo] of this.textures) {
      if (textureInfo.texture) {
        this.gl.deleteTexture(textureInfo.texture);
      }
      if (textureInfo.isVideo && textureInfo.videoElement) {
        textureInfo.videoElement.pause();
        textureInfo.videoElement.src = '';
        textureInfo.videoElement.load();
      }
    }
    this.textures.clear();

    // Cleanup cache resources
    for (const [, cacheProgram] of this.cachePrograms) {
      if (cacheProgram) {
        this.gl.deleteProgram(cacheProgram);
      }
    }
    this.cachePrograms.clear();

    for (const [, cacheInfo] of this.caches) {
      if (cacheInfo.texture) {
        this.gl.deleteTexture(cacheInfo.texture);
      }
      if (cacheInfo.framebuffer) {
        this.gl.deleteFramebuffer(cacheInfo.framebuffer);
      }
    }
    this.caches.clear();

    this.log('WebGL renderer cleanup complete');
  }

  canGetValue() {
    return false;
  }




  initWebGL() {
    // Try to get WebGL2 context first (required for caches)
    this.gl = this.canvas.getContext('webgl2', { preserveDrawingBuffer: true });

    if (!this.gl) {
      // Fall back to WebGL1
      this.gl = this.canvas.getContext('webgl', { preserveDrawingBuffer: true });
      if (!this.gl) {
        this.error('WebGL not supported');
        return false;
      }
      this.isWebGL2 = false;
    } else {
      this.isWebGL2 = true;
    }

    // Check WebGL limits
    const maxTextureUnits = this.gl.getParameter(this.gl.MAX_TEXTURE_IMAGE_UNITS);
    this.maxTextureUnits = Math.min(maxTextureUnits, 8); // Conservative limit

    // Initialize available texture units pool
    this.availableTextureUnits = [];
    for (let i = 0; i < this.maxTextureUnits; i++) {
      this.availableTextureUnits.push(i);
    }

    return true;
  }

  setupQuadGeometry() {
    const vertices = new Float32Array([
      -1, -1,   // bottom-left
       1, -1,   // bottom-right
      -1,  1,   // top-left
      -1,  1,   // top-left
       1, -1,   // bottom-right
       1,  1    // top-right
    ]);

    const buffer = this.gl.createBuffer();
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, buffer);
    this.gl.bufferData(this.gl.ARRAY_BUFFER, vertices, this.gl.STATIC_DRAW);
    this.vertexBuffer = buffer;
  }

  compileShaders() {
    // Use WebGL2 syntax if we have caches (which require WebGL2)
    const useWebGL2 = this.isWebGL2 && this.caches.size > 0;
    const versionDirective = useWebGL2 ? '#version 300 es' : '';
    const attributeKeyword = useWebGL2 ? 'in' : 'attribute';
    const varyingKeyword = useWebGL2 ? 'out' : 'varying';

    const vertexShader = `${versionDirective}
      ${attributeKeyword} vec2 a_position;
      ${varyingKeyword} vec2 v_texCoord;

      void main() {
        gl_Position = vec4(a_position, 0.0, 1.0);
        v_texCoord = (a_position + 1.0) * 0.5;
        v_texCoord.y = 1.0 - v_texCoord.y;
      }
    `;

    let fragmentShader;
    try {
      fragmentShader = this.generateFragmentShader();
    } catch (error) {
      this.error('Fragment shader generation failed:', error);
      console.error('[WebGL] Fragment shader generation error:', error);
      return false;
    }

    if (!fragmentShader) {
      this.error('Fragment shader generation returned null');
      return false;
    }

    // Store for viewing
    this.lastCompiledFragmentShader = fragmentShader;

    this.program = this.createProgram(vertexShader, fragmentShader);
    if (!this.program) {
      return false;
    }

    this.setupProgram();
    return true;
  }

  compileCacheShaders() {
    if (this.caches.size === 0) {
      return;
    }

    // Generate separate shader programs for each cache write (WebGL2 syntax)
    const vertexShader = `#version 300 es
      in vec2 a_position;
      out vec2 v_texCoord;

      void main() {
        gl_Position = vec4(a_position, 0.0, 1.0);
        v_texCoord = (a_position + 1.0) * 0.5;
        v_texCoord.y = 1.0 - v_texCoord.y;
      }
    `;

    for (const [instName, cacheInfo] of this.caches) {
      try {
        const fragmentShader = this.generateCacheFragmentShader(instName, cacheInfo);
        const program = this.createProgram(vertexShader, fragmentShader);

        if (program) {
          this.cachePrograms.set(instName, program);
        } else {
          this.error(`Failed to compile cache write shader for ${instName}`);
        }
      } catch (error) {
        this.error(`Cache shader generation failed for ${instName}:`, error);
        console.error('[WebGL] Cache shader error for', instName, ':', error);
      }
    }
  }

  generateCacheFragmentShader(instName, cacheInfo) {
    // Set flag to indicate we're generating a cache shader (always WebGL2)
    this.generatingCacheShader = true;

    try {
      // Generate a shader that includes dependencies and outputs the source expressions
      const instanceOutputs = {};
      const glslCode = [];
      const globalScope = {};

      // Get render graph to determine dependencies
      const graph = this.coordinator?.graph;
      const sourceExprs = cacheInfo.sourceExprs || [cacheInfo.sourceExpr]; // Support both old and new format

      if (!this.currentAST) {
        this.error('No AST available for cache shader generation');
        throw new Error('No AST available');
      }

      // Find all dependencies of all source expressions
      const deps = new Set();
      for (const sourceExpr of sourceExprs) {
        this.findExprDependencies(sourceExpr, deps);
      }

      // Process dependency statements in order
      if (graph && graph.execOrder && this.currentAST.statements) {
        for (const depName of graph.execOrder) {
          if (deps.has(depName)) {
            // Find statements that define this instance
            // Handle both InstanceBinding (name property) and CallInstance (inst property)
            const stmts = this.currentAST.statements.filter(s =>
              (s.type === 'InstanceBinding' && s.name === depName) ||
              (s.type === 'CallInstance' && s.inst === depName)
            );
            for (const stmt of stmts) {
              // Skip the cache statement itself
              if (stmt.expr?.type === 'Call' && stmt.expr.name === 'cache') {
                continue;
              }
              if (stmt.type === 'CallInstance' && stmt.callee === 'cache') {
                continue;
              }
              this.processStatement(stmt, glslCode, instanceOutputs, globalScope);
            }
          }
        }
      }

      // Compile all source expressions
      const sourceCodes = sourceExprs.map(expr =>
        this.compileToGLSL(expr, this.env, instanceOutputs, globalScope)
      );

      // Build output vec4 - pad with 0.0 if fewer than 4 channels
      const channels = ['r', 'g', 'b', 'a'];
      const outputComponents = channels.map((_, i) =>
        sourceCodes[i] || '0.0'
      );

      // Generate texture uniform declarations (needed for dependencies like load())
      const textureUniforms = [];
      for (const [, textureInfo] of this.textures) {
        textureUniforms.push(`uniform sampler2D ${textureInfo.uniformName};`);
      }

      return `#version 300 es
      precision highp float;

      uniform vec2 u_resolution;
      uniform float u_time;
      uniform float u_frame;
      uniform float u_abstime;
      uniform float u_absframe;
      uniform vec2 u_mouse;

      ${textureUniforms.join('\n      ')}

      in vec2 v_texCoord;
      out vec4 fragColor;

      void main() {
        vec2 uv = v_texCoord;

        // Dependency computations
${glslCode.join('\n')}

        // Source values written to RGBA channels
        fragColor = vec4(${outputComponents.join(', ')});
      }
    `;
    } finally {
      // Always reset the flag
      this.generatingCacheShader = false;
    }
  }

  findExprDependencies(expr, deps) {
    if (!expr) return;

    if (expr.type === 'StrandAccess') {
      const baseName = expr.base?.name || expr.base;
      if (baseName !== 'me' && baseName !== 'mouse') {
        deps.add(baseName);
      }
    } else if (expr.type === 'Bin') {
      this.findExprDependencies(expr.left, deps);
      this.findExprDependencies(expr.right, deps);
    } else if (expr.type === 'Unary') {
      this.findExprDependencies(expr.expr, deps);
    } else if (expr.type === 'Call') {
      for (const arg of expr.args || []) {
        this.findExprDependencies(arg, deps);
      }
    } else if (expr.type === 'If') {
      this.findExprDependencies(expr.condition, deps);
      this.findExprDependencies(expr.thenExpr, deps);
      this.findExprDependencies(expr.elseExpr, deps);
    } else if (expr.type === 'StrandRemap') {
      const baseName = expr.base?.name || expr.base;
      if (baseName !== 'me' && baseName !== 'mouse') {
        deps.add(baseName);
      }
      for (const mapping of expr.mappings || []) {
        this.findExprDependencies(mapping.source, deps);
        this.findExprDependencies(mapping.target, deps);
      }
    } else if (expr.type === 'Tuple') {
      for (const item of expr.items || []) {
        this.findExprDependencies(item, deps);
      }
    } else if (expr.type === 'Index') {
      this.findExprDependencies(expr.base, deps);
      this.findExprDependencies(expr.index, deps);
    }
  }

  setupProgram() {
    const gl = this.gl;
    gl.useProgram(this.program);

    // Setup attributes
    const positionLoc = gl.getAttribLocation(this.program, 'a_position');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vertexBuffer);
    gl.enableVertexAttribArray(positionLoc);
    gl.vertexAttribPointer(positionLoc, 2, gl.FLOAT, false, 0, 0);

    // Cache uniform locations
    this.cacheUniformLocations();
  }

  cacheUniformLocations() {
    const gl = this.gl;
    this.uniforms = {
      resolution: gl.getUniformLocation(this.program, 'u_resolution'),
      time: gl.getUniformLocation(this.program, 'u_time'),
      frame: gl.getUniformLocation(this.program, 'u_frame'),
      abstime: gl.getUniformLocation(this.program, 'u_abstime'),
      absframe: gl.getUniformLocation(this.program, 'u_absframe'),
      fps: gl.getUniformLocation(this.program, 'u_fps'),
      loop: gl.getUniformLocation(this.program, 'u_loop'),
      bpm: gl.getUniformLocation(this.program, 'u_bpm'),
      timesig_num: gl.getUniformLocation(this.program, 'u_timesig_num'),
      timesig_den: gl.getUniformLocation(this.program, 'u_timesig_den'),
      beat: gl.getUniformLocation(this.program, 'u_beat'),
      measure: gl.getUniformLocation(this.program, 'u_measure'),
      mouse: gl.getUniformLocation(this.program, 'u_mouse')
    };

    // Cache texture uniform locations
    for (const [, textureInfo] of this.textures) {
      this.uniforms[textureInfo.uniformName] = gl.getUniformLocation(this.program, textureInfo.uniformName);
      if (this.uniforms[textureInfo.uniformName]) {
        gl.uniform1i(this.uniforms[textureInfo.uniformName], textureInfo.unit);
      }
    }

    // Cache parameter uniform locations
    if (this.env.parameters) {
      for (const [paramName] of this.env.parameters) {
        const uniformName = `u_param_${paramName}`;
        this.uniforms[uniformName] = gl.getUniformLocation(this.program, uniformName);
      }
    }

    // Cache uniform locations for caches
    for (const [instName, cacheInfo] of this.caches) {
      const texUniformName = cacheInfo.uniformName;
      const ptrUniformName = `u_cache_${instName}_writeptr`;

      this.uniforms[texUniformName] = gl.getUniformLocation(this.program, texUniformName);
      this.uniforms[ptrUniformName] = gl.getUniformLocation(this.program, ptrUniformName);

      // Bind cache texture to its texture unit
      if (this.uniforms[texUniformName]) {
        gl.uniform1i(this.uniforms[texUniformName], cacheInfo.unit);
      }
    }
  }


  updateVideoTextures() {
    const gl = this.gl;

    for (const [, textureInfo] of this.textures) {
      if (textureInfo.isVideo && textureInfo.videoElement) {
        const video = textureInfo.videoElement;

        // Only update if video has new frame data
        if (video.readyState >= video.HAVE_CURRENT_DATA) {
          gl.activeTexture(gl.TEXTURE0 + textureInfo.unit);
          gl.bindTexture(gl.TEXTURE_2D, textureInfo.texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        }
      }
    }
  }

  updateUniforms() {
    const gl = this.gl;
    const env = this.env;

    // Set resolution
    gl.uniform2f(this.uniforms.resolution, env.resW, env.resH);

    // Time uniforms
    const absTime = (Date.now() - env.startTime) / 1000;
    const beatsPerSecond = env.bpm / 60;
    gl.uniform1f(this.uniforms.time, (env.frame % env.loop) / env.targetFps);
    gl.uniform1f(this.uniforms.frame, env.frame % env.loop);
    gl.uniform1f(this.uniforms.abstime, absTime);
    gl.uniform1f(this.uniforms.absframe, env.frame);
    gl.uniform1f(this.uniforms.fps, env.targetFps);
    gl.uniform1f(this.uniforms.loop, env.loop);
    gl.uniform1f(this.uniforms.bpm, env.bpm);
    gl.uniform1f(this.uniforms.timesig_num, env.timesig_num);
    gl.uniform1f(this.uniforms.timesig_den, env.timesig_denom);
    gl.uniform1f(this.uniforms.beat, Math.floor(absTime * beatsPerSecond) % env.timesig_num);
    gl.uniform1f(this.uniforms.measure, Math.floor(absTime * beatsPerSecond / env.timesig_num));

    gl.uniform2f(this.uniforms.mouse, env.mouse.x, env.mouse.y);

    // Set parameter uniforms
    if (env.parameters) {
      for (const [paramName, paramStrand] of env.parameters) {
        const uniformName = `u_param_${paramName}`;
        if (this.uniforms[uniformName]) {
          gl.uniform1f(this.uniforms[uniformName], paramStrand.value);
        }
      }
    }

    // Set cache write pointer uniforms
    for (const [instName, cacheInfo] of this.caches) {
      const ptrUniformName = `u_cache_${instName}_writeptr`;
      if (this.uniforms[ptrUniformName]) {
        gl.uniform1i(this.uniforms[ptrUniformName], cacheInfo.writeptr);
      }
    }
  }

  drawFrame() {
    const gl = this.gl;

    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    this.env.frame++;
  }

  // ===== Shader Generation =====

  getTextureFunctionName() {
    // Cache shaders are always WebGL2, so always use 'texture'
    if (this.generatingCacheShader) {
      return 'texture';
    }
    // Use 'texture' for WebGL2, 'texture2D' for WebGL1
    return (this.isWebGL2 && this.caches.size > 0) ? 'texture' : 'texture2D';
  }

  generateFragmentShader() {

    if (!this.displayStatement || !this.currentAST) {
      this.error('No display statement or AST available');
      return null;
    }

    const program = this.currentAST;

    const instanceOutputs = {};
    const glslCode = [];
    const spindleFunctions = [];

    // Generate GLSL functions for user-defined spindles
    try {
      for (const [spindleName, spindleDef] of this.env.spindles) {
        if (this.canCompileSpindleToGLSL(spindleDef)) {
          const glslFunction = this.generateSpindleGLSL(spindleDef);
          spindleFunctions.push(glslFunction);
        }
      }
    } catch (error) {
      this.error('Error in spindle processing:', error);
      throw error;
    }

    // Process all statements in dependency order
    const globalScope = {};

    // Get the render graph from coordinator to use execution order
    const graph = this.coordinator?.graph;

    try {
      if (graph && graph.execOrder && graph.execOrder.length > 0) {
        // Process in execution order from the graph
        for (const instanceName of graph.execOrder) {
          // Find ALL statements that define this instance (could be multiple outputs)
          const stmts = program.statements.filter(s =>
            s.type === 'InstanceBinding' && s.name === instanceName
          );
          for (const stmt of stmts) {
            this.processStatement(stmt, glslCode, instanceOutputs, globalScope);
          }
        }

        // Process any remaining statements (like DisplayStmt, RenderStmt)
        for (const stmt of program.statements) {
          if (stmt.type !== 'InstanceBinding') {
            this.processStatement(stmt, glslCode, instanceOutputs, globalScope);
          }
        }
      } else {
        // Fallback: process in source order if no graph available
        for (const stmt of program.statements) {
          this.processStatement(stmt, glslCode, instanceOutputs, globalScope);
        }
      }
    } catch (error) {
      this.error('Error in statement processing:', error);
      throw error;
    }

    // Compile render/display statement
    let rCode = '0.0', gCode = '0.0', bCode = '0.0';

    // Handle named arguments in render statements
    if (this.displayStatement.type === 'RenderStmt' && this.displayStatement.namedArgs && this.displayStatement.namedArgs.size > 0) {
      const namedArgs = this.displayStatement.namedArgs;
      if (namedArgs.has('r')) {
        rCode = this.compileToGLSL(namedArgs.get('r'), this.env, instanceOutputs, globalScope);
      }
      if (namedArgs.has('g')) {
        gCode = this.compileToGLSL(namedArgs.get('g'), this.env, instanceOutputs, globalScope);
      }
      if (namedArgs.has('b')) {
        bCode = this.compileToGLSL(namedArgs.get('b'), this.env, instanceOutputs, globalScope);
      }
      if (namedArgs.has('rgb')) {
        const rgbExpr = this.compileToGLSL(namedArgs.get('rgb'), this.env, instanceOutputs, globalScope);
        rCode = gCode = bCode = rgbExpr;
      }
    } else if (this.displayStatement.args && this.displayStatement.args.length === 1) {
      const arg = this.displayStatement.args[0];
      if (arg.type === 'Var') {
        const instName = arg.name;
        const availableOutputs = Object.keys(instanceOutputs).filter(key => key.startsWith(instName + '@'));

        if (availableOutputs.length >= 3) {
          const [r, g, b] = availableOutputs.slice(0, 3);
          rCode = instanceOutputs[r] || '0.0';
          gCode = instanceOutputs[g] || '0.0';
          bCode = instanceOutputs[b] || '0.0';
        } else if (availableOutputs.length === 1) {
          const singleOut = instanceOutputs[availableOutputs[0]];
          rCode = gCode = bCode = singleOut;
        }
      }
    } else if (this.displayStatement.args && this.displayStatement.args.length >= 3) {
      rCode = this.compileToGLSL(this.displayStatement.args[0], this.env, instanceOutputs, globalScope);
      gCode = this.compileToGLSL(this.displayStatement.args[1], this.env, instanceOutputs, globalScope);
      bCode = this.compileToGLSL(this.displayStatement.args[2], this.env, instanceOutputs, globalScope);
    }

    // Generate texture uniform declarations
    const textureUniforms = [];
    for (const [, textureInfo] of this.textures) {
      textureUniforms.push(`uniform sampler2D ${textureInfo.uniformName};`);
    }

    // Generate parameter uniform declarations
    const parameterUniforms = [];
    if (this.env.parameters) {
      for (const [paramName] of this.env.parameters) {
        parameterUniforms.push(`uniform float u_param_${paramName};`);
      }
    }

    // Generate cache uniform declarations
    const cacheUniforms = [];
    for (const [instName, cacheInfo] of this.caches) {
      cacheUniforms.push(`uniform highp sampler2DArray ${cacheInfo.uniformName};`);
      cacheUniforms.push(`uniform int u_cache_${instName}_writeptr;`);
    }

    // Use WebGL2 syntax if we have caches (which require WebGL2)
    const useWebGL2 = this.isWebGL2 && this.caches.size > 0;
    const versionDirective = useWebGL2 ? '#version 300 es' : '';
    const varyingKeyword = useWebGL2 ? 'in' : 'varying';
    const outColorDeclaration = useWebGL2 ? 'out vec4 fragColor;' : '';
    const fragColorVar = useWebGL2 ? 'fragColor' : 'gl_FragColor';

    return `${versionDirective}
      precision highp float;

      uniform vec2 u_resolution;
      uniform float u_time;
      uniform float u_frame;
      uniform float u_abstime;
      uniform float u_absframe;
      uniform float u_fps;
      uniform float u_loop;
      uniform float u_bpm;
      uniform float u_timesig_num;
      uniform float u_timesig_den;
      uniform float u_beat;
      uniform float u_measure;
      uniform vec2 u_mouse;
      ${textureUniforms.join('\n      ')}
      ${parameterUniforms.join('\n      ')}
      ${cacheUniforms.join('\n      ')}

      ${varyingKeyword} vec2 v_texCoord;
      ${outColorDeclaration}

      // Fast noise function for GPU
      float hash(vec3 p) {
        p = fract(p * vec3(443.8975, 397.2973, 491.1871));
        p += dot(p, p.yxz + 19.19);
        return fract((p.x + p.y) * p.z);
      }

      float noise3(float x, float y, float t) {
        vec3 i = floor(vec3(x, y, t));
        vec3 f = fract(vec3(x, y, t));
        f = f * f * (3.0 - 2.0 * f);

        float n000 = hash(i);
        float n100 = hash(i + vec3(1.0, 0.0, 0.0));
        float n010 = hash(i + vec3(0.0, 1.0, 0.0));
        float n110 = hash(i + vec3(1.0, 1.0, 0.0));
        float n001 = hash(i + vec3(0.0, 0.0, 1.0));
        float n101 = hash(i + vec3(1.0, 0.0, 1.0));
        float n011 = hash(i + vec3(0.0, 1.0, 1.0));
        float n111 = hash(i + vec3(1.0, 1.0, 1.0));

        float x00 = mix(n000, n100, f.x);
        float x10 = mix(n010, n110, f.x);
        float x01 = mix(n001, n101, f.x);
        float x11 = mix(n011, n111, f.x);

        float y0 = mix(x00, x10, f.y);
        float y1 = mix(x01, x11, f.y);

        return mix(y0, y1, f.z);
      }

      // User-defined spindle functions
      ${spindleFunctions.join('\n      ')}

      void main() {
        vec2 uv = v_texCoord;

        // Computed variables and instances
${glslCode.join('\n')}

        // Final color calculation
        float r = ${rCode};
        float g = ${gCode};
        float b = ${bCode};

        ${fragColorVar} = vec4(
          clamp(r, 0.0, 1.0),
          clamp(g, 0.0, 1.0),
          clamp(b, 0.0, 1.0),
          1.0
        );
      }
    `;
  }

  processStatement(stmt, glslCode, instanceOutputs, globalScope) {
    // Skip environment parameter updates
    if (stmt.type === 'Direct' && stmt.name === 'me') {
      return;
    }

    // Handle InstanceBinding with load() - map outputs positionally to RGBA
    if (stmt.type === 'InstanceBinding' && stmt.expr && stmt.expr.type === 'Call' && stmt.expr.name === 'load') {
      const imagePath = stmt.expr.args[0] && stmt.expr.args[0].type === 'Str' ? stmt.expr.args[0].v : null;
      if (imagePath) {
        const textureInfo = this.loadTexture(imagePath, stmt.name);
        if (!textureInfo) {
          this.warn(`Failed to load texture, skipping: ${stmt.name}`);
          return;
        }

        // Map outputs positionally: first output -> .r, second -> .g, third -> .b, fourth -> .a
        const components = ['.r', '.g', '.b', '.a'];
        for (let i = 0; i < stmt.outputs.length; i++) {
          const outputName = stmt.outputs[i];
          const varName = `${stmt.name}_${outputName}`;
          const component = components[Math.min(i, 3)];

          glslCode.push(`        float ${varName} = ${this.getTextureFunctionName()}(${textureInfo.uniformName}, v_texCoord)${component};`);
          instanceOutputs[`${stmt.name}@${outputName}`] = varName;
          globalScope[varName] = varName;
        }
      }
      return;
    }

    // Handle InstanceBinding with camera() - map outputs positionally to RGBA
    if (stmt.type === 'InstanceBinding' && stmt.expr && stmt.expr.type === 'Call' && stmt.expr.name === 'camera') {
      const textureInfo = this.loadCameraTexture(stmt.name);
      if (!textureInfo) {
        this.warn(`Failed to load camera, skipping: ${stmt.name}`);
        return;
      }

      // Compile texture coordinates from arguments, or use v_texCoord if no args
      let texCoordX = 'v_texCoord.x';
      let texCoordY = 'v_texCoord.y';

      if (stmt.expr.args && stmt.expr.args.length >= 2) {
        texCoordX = this.compileToGLSL(stmt.expr.args[0], this.env, instanceOutputs, globalScope);
        texCoordY = this.compileToGLSL(stmt.expr.args[1], this.env, instanceOutputs, globalScope);
      }

      // Map outputs positionally: first output -> .r, second -> .g, third -> .b, fourth -> .a
      const components = ['.r', '.g', '.b', '.a'];
      for (let i = 0; i < stmt.outputs.length; i++) {
        const outputName = stmt.outputs[i];
        const varName = `${stmt.name}_${outputName}`;
        const component = components[Math.min(i, 3)];

        glslCode.push(`        float ${varName} = ${this.getTextureFunctionName()}(${textureInfo.uniformName}, vec2(${texCoordX}, ${texCoordY}))${component};`);
        instanceOutputs[`${stmt.name}@${outputName}`] = varName;
        globalScope[varName] = varName;
      }
      return;
    }

    // Handle InstanceBinding with cache() - create temporal feedback loop
    if (stmt.type === 'InstanceBinding' && stmt.expr && stmt.expr.type === 'Call' && stmt.expr.name === 'cache') {
      // cache(source_strand, trigger, cache_size)
      if (stmt.expr.args && stmt.expr.args.length >= 3) {
        const sourceExpr = stmt.expr.args[0];
        const triggerExpr = stmt.expr.args[1];
        const sizeExpr = stmt.expr.args[2];

        // Extract cache size (must be a number)
        let cacheSize = 10; // default
        if (sizeExpr.type === 'Num') {
          cacheSize = Math.floor(sizeExpr.v);
        }

        const cacheInfo = this.initCacheStorage(stmt.name, cacheSize, sourceExpr, triggerExpr);
        if (!cacheInfo) {
          this.warn(`Failed to initialize cache, skipping: ${stmt.name}`);
          return;
        }

        // Create output strands: @r (spatial data) and @k (temporal index)
        // For now, in the shader we'll access the cache texture directly
        // The actual cache writing happens in a separate pass (handled in render())

        // Register cache texture outputs
        // @r outputs will sample from the cache texture
        // @k is a special strand that evaluates to temporal offset (default 0)

        for (const outputName of stmt.outputs) {
          const varName = `${stmt.name}_${outputName}`;

          if (outputName === 'k') {
            // @k strand - temporal index (defaults to 0)
            glslCode.push(`        float ${varName} = 0.0;`);
          } else {
            // @r or other spatial output - sample from cache
            // Note: actual sampling will be handled in compileToGLSL for StrandAccessExpr
            // For now, just register as placeholder
            glslCode.push(`        float ${varName} = 0.0; // cache placeholder`);
          }

          instanceOutputs[`${stmt.name}@${outputName}`] = varName;
          globalScope[varName] = varName;
        }
      }
      return;
    }

    // Handle InstanceBinding with StrandRemapExpr
    if (stmt.type === 'InstanceBinding' && stmt.expr && stmt.expr.type === 'StrandRemap') {
      for (const outputName of stmt.outputs) {
        const varName = `${stmt.name}_${outputName}`;
        const glslExpr = this.compileToGLSL(stmt.expr, this.env, instanceOutputs, globalScope);

        glslCode.push(`        float ${varName} = ${glslExpr};`);
        instanceOutputs[`${stmt.name}@${outputName}`] = varName;
        globalScope[varName] = varName;
      }
      return;
    }

    // Handle general InstanceBinding (e.g., test<t> = sin(me@abstime))
    if (stmt.type === 'InstanceBinding') {
      for (const outputName of stmt.outputs) {
        const varName = `${stmt.name}_${outputName}`;
        const glslExpr = this.compileToGLSL(stmt.expr, this.env, instanceOutputs, globalScope);

        glslCode.push(`        float ${varName} = ${glslExpr};`);
        instanceOutputs[`${stmt.name}@${outputName}`] = varName;
        globalScope[varName] = varName;
      }
      return;
    }

    // Handle different statement types
    if (stmt.type === 'Let' || stmt.type === 'LetBinding') {
      const varName = stmt.name;
      const glslExpr = this.compileToGLSL(stmt.expr, this.env, instanceOutputs, globalScope);
      glslCode.push(`        float ${varName} = ${glslExpr};`);
      globalScope[varName] = varName;
      instanceOutputs[varName] = varName;
    }
    else if (stmt.type === 'Assign' || stmt.type === 'Assignment') {
      const varName = stmt.name;
      const op = stmt.op;
      const glslExpr = this.compileToGLSL(stmt.expr, this.env, instanceOutputs, globalScope);

      if (op === '=') {
        if (!globalScope[varName]) {
          glslCode.push(`        float ${varName} = ${glslExpr};`);
          globalScope[varName] = varName;
        } else {
          glslCode.push(`        ${varName} = ${glslExpr};`);
        }
      } else {
        // Compound assignment
        if (!globalScope[varName]) {
          glslCode.push(`        float ${varName} = 0.0;`);
          globalScope[varName] = varName;
        }
        if (op === '+=') glslCode.push(`        ${varName} += ${glslExpr};`);
        else if (op === '-=') glslCode.push(`        ${varName} -= ${glslExpr};`);
        else if (op === '*=') glslCode.push(`        ${varName} *= ${glslExpr};`);
        else if (op === '/=') glslCode.push(`        ${varName} /= max(${glslExpr}, 0.000001);`);
      }
      instanceOutputs[varName] = varName;
    }
    else if (stmt.type === 'Direct') {
      // Special handling for StrandRemap expressions
      if (stmt.expr && stmt.expr.type === 'StrandRemap') {
        this.compileStrandRemapDirect(stmt, glslCode, instanceOutputs, globalScope);
      } else {
        for (let i = 0; i < stmt.outs.length; i++) {
          const outputName = stmt.outs[i];
          const varName = `${stmt.name}_${outputName}`;
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, instanceOutputs, globalScope);

          glslCode.push(`        float ${varName} = ${glslExpr};`);
          instanceOutputs[`${stmt.name}@${outputName}`] = varName;
          globalScope[varName] = varName;

          if (stmt.outs.length === 1) {
            instanceOutputs[stmt.name] = varName; // Allow direct access
          }
        }
      }
    }
    else if (stmt.type === 'CallInstance' && stmt.callee === 'load') {
      // Handle image/media loading
      const imagePath = stmt.args[0] && stmt.args[0].type === 'Str' ? stmt.args[0].v : null;
      if (imagePath) {
        const textureInfo = this.loadTexture(imagePath, stmt.inst);
        if (!textureInfo) {
          this.warn(`Failed to load texture, skipping: ${stmt.inst}`);
          return;
        }

        for (const output of stmt.outs) {
          const outName = typeof output === 'string' ? output : (output.name || output.alias);
          const varName = `${stmt.inst}_${outName}`;

          // Map output names to texture components more flexibly
          let component = '.r'; // default
          if (outName === 'r' || outName === 'red') component = '.r';
          else if (outName === 'g' || outName === 'green') component = '.g';
          else if (outName === 'b' || outName === 'blue') component = '.b';
          else if (outName === 'a' || outName === 'alpha') component = '.a';
          else {
            // For arbitrary names, use position-based mapping
            const outputIndex = stmt.outs.indexOf(output);
            component = ['.r', '.g', '.b', '.a'][Math.min(outputIndex, 3)];
          }

          glslCode.push(`        float ${varName} = ${this.getTextureFunctionName()}(${textureInfo.uniformName}, v_texCoord)${component};`);
          instanceOutputs[`${stmt.inst}@${outName}`] = varName;
        }
      }
    }
    else if (stmt.type === 'CallInstance' && stmt.callee === 'camera') {
      const textureInfo = this.loadCameraTexture(stmt.inst);
      if (!textureInfo) {
        this.warn(`Failed to load camera, skipping: ${stmt.inst}`);
        return;
      }

      // Compile texture coordinates from arguments, or use v_texCoord if no args
      let texCoordX = 'v_texCoord.x';
      let texCoordY = 'v_texCoord.y';

      if (stmt.args && stmt.args.length >= 2) {
        texCoordX = this.compileToGLSL(stmt.args[0], this.env, instanceOutputs, globalScope);
        texCoordY = this.compileToGLSL(stmt.args[1], this.env, instanceOutputs, globalScope);
      }

      for (const output of stmt.outs) {
        const outName = typeof output === 'string' ? output : (output.name || output.alias);
        const varName = `${stmt.inst}_${outName}`;

        let component = '.r'; // default
        if (outName === 'r' || outName === 'red') component = '.r';
        else if (outName === 'g' || outName === 'green') component = '.g';
        else if (outName === 'b' || outName === 'blue') component = '.b';
        else if (outName === 'a' || outName === 'alpha') component = '.a';
        else {
          // For arbitrary names, use position-based mapping
          const outputIndex = stmt.outs.indexOf(output);
          component = ['.r', '.g', '.b', '.a'][Math.min(outputIndex, 3)];
        }

        glslCode.push(`        float ${varName} = ${this.getTextureFunctionName()}(${textureInfo.uniformName}, vec2(${texCoordX}, ${texCoordY}))${component};`);
        instanceOutputs[`${stmt.inst}@${outName}`] = varName;
      }
    }
    else if (stmt.type === 'CallInstance' && stmt.callee === 'cache') {
      // Handle multi-call cache: cache<3>(img, signal, 20)::cached<r,g,b>
      // or cache<3>(<img@r,img@g,img@b>, signal, 20)::cached<r,g,b>
      if (stmt.args && stmt.args.length >= 3) {
        const sourceArg = stmt.args[0];
        const triggerExpr = stmt.args[1];
        const sizeExpr = stmt.args[2];

        // Extract cache size
        let cacheSize = 10; // default
        if (sizeExpr.type === 'Num') {
          cacheSize = Math.floor(sizeExpr.v);
        }

        // Build source expressions for each output strand
        let sourceExprs = [];

        // Check if sourceArg is a Tuple (explicit strand list like <img@r,img@g,img@b>)
        if (sourceArg.type === 'Tuple' && sourceArg.items) {
          // Use the tuple items directly as source expressions
          sourceExprs = sourceArg.items;
        } else {
          // sourceArg is a Var like "img" - construct strand accesses from output names
          const sourceBaseName = sourceArg.name || sourceArg;
          for (const output of stmt.outs) {
            const outName = typeof output === 'string' ? output : (output.name || output.alias);
            sourceExprs.push({
              type: 'StrandAccess',
              base: { type: 'Var', name: sourceBaseName },
              out: outName
            });
          }
        }

        const cacheInfo = this.initCacheStorage(stmt.inst, cacheSize, sourceExprs, triggerExpr);
        if (!cacheInfo) {
          this.warn(`Failed to initialize cache, skipping: ${stmt.inst}`);
          return;
        }

        // Register output strands: @r, @g, @b (spatial) and @k (temporal)
        for (const output of stmt.outs) {
          const outName = typeof output === 'string' ? output : (output.name || output.alias);
          const varName = `${stmt.inst}_${outName}`;

          if (outName === 'k') {
            glslCode.push(`        float ${varName} = 0.0;`);
          } else {
            // Placeholder - actual sampling handled in compileToGLSL
            glslCode.push(`        float ${varName} = 0.0; // cache placeholder`);
          }

          instanceOutputs[`${stmt.inst}@${outName}`] = varName;
          globalScope[varName] = varName;
        }

        // Also add @k if not explicitly in outputs
        if (!stmt.outs.some(o => (typeof o === 'string' ? o : o.name) === 'k')) {
          const kVarName = `${stmt.inst}_k`;
          glslCode.push(`        float ${kVarName} = 0.0;`);
          instanceOutputs[`${stmt.inst}@k`] = kVarName;
          globalScope[kVarName] = kVarName;
        }
      }
    }
    else if (stmt.type === 'CallInstance' && stmt.callee !== 'load' && stmt.callee !== 'camera') {
      // Handle general spindle calls
      console.log('[WebGL] Processing CallInstance:', stmt.callee, 'inst:', stmt.inst);
      this.compileSpindleToGLSL(stmt, glslCode, instanceOutputs);
    }
  }

  // ===== GLSL Compilation with match/inst =====

  compileToGLSL(node, env, instanceOutputs = {}, localScope = {}) {
    if (Array.isArray(node)) {
      return node.length === 1 ? this.compileToGLSL(node[0], env, instanceOutputs, localScope) : '0.0';
    }
    const result = match(node,
      inst(NumExpr, _), (v) => v.toString() + (Number.isInteger(v) ? '.0' : ''),

      inst(StrExpr, _), () => '0.0',

      inst(MeExpr, _), (field) => {
        return match(field,
          'x', () => 'v_texCoord.x',
          'y', () => 'v_texCoord.y',
          'time', () => 'u_time',
          'frame', () => 'u_frame',
          'abstime', () => 'u_abstime',
          'absframe', () => 'u_absframe',
          'width', () => 'u_resolution.x',
          'height', () => 'u_resolution.y',
          'fps', () => 'u_fps',
          'loop', () => 'u_loop',
          'bpm', () => 'u_bpm',
          'beat', () => 'u_beat',
          'measure', () => 'u_measure',
          _, (n) => '0.0'
        );
      },

      inst(MouseExpr, _), (field) => field === 'x' ? 'u_mouse.x' : field === 'y' ? 'u_mouse.y' : '0.0',

      inst(BinaryExpr, _, _, _), (op, left, right) => {
        const leftCode = this.compileToGLSL(left, env, instanceOutputs, localScope);
        const rightCode = this.compileToGLSL(right, env, instanceOutputs, localScope);

        return match(op,
          '+', () => `(${leftCode} + ${rightCode})`,
          '-', () => `(${leftCode} - ${rightCode})`,
          '*', () => `(${leftCode} * ${rightCode})`,
          '/', () => `(${leftCode} / max(${rightCode}, 0.000001))`,
          '^', () => `pow(${leftCode}, ${rightCode})`,
          '%', () => `mod(${leftCode}, ${rightCode})`,
          '==', () => `(${leftCode} == ${rightCode} ? 1.0 : 0.0)`,
          '!=', () => `(${leftCode} != ${rightCode} ? 1.0 : 0.0)`,
          '<<', () => `(${leftCode} < ${rightCode} ? 1.0 : 0.0)`,
          '>>', () => `(${leftCode} > ${rightCode} ? 1.0 : 0.0)`,
          '<=', () => `(${leftCode} <= ${rightCode} ? 1.0 : 0.0)`,
          '>=', () => `(${leftCode} >= ${rightCode} ? 1.0 : 0.0)`,
          'AND', () => `(${leftCode} > 0.0 && ${rightCode} > 0.0 ? 1.0 : 0.0)`,
          'OR', () => `(${leftCode} > 0.0 || ${rightCode} > 0.0 ? 1.0 : 0.0)`,
          _, (n) => '0.0'
        );
      },

      inst(UnaryExpr, _, _), (op, expr) => {
        const arg = this.compileToGLSL(expr, env, instanceOutputs, localScope);
        return match(op,
          '-', () => `(-${arg})`,
          'NOT', () => `(${arg} > 0.0 ? 0.0 : 1.0)`,
          _, (n) => {
            const mathFn = this.getMathFunction(op);
            return mathFn ? `${mathFn}(${arg})` : `(-${arg})`;
          }
        );
      },

      inst(IfExpr, _, _, _), (condition, thenExpr, elseExpr) => {
        const cond = this.compileToGLSL(condition, env, instanceOutputs, localScope);
        const thenCode = this.compileToGLSL(thenExpr, env, instanceOutputs, localScope);
        const elseCode = this.compileToGLSL(elseExpr, env, instanceOutputs, localScope);
        return `(${cond} > 0.0 ? ${thenCode} : ${elseCode})`;
      },

      inst(CallExpr, _, _), (name, args) => {
        const argCodes = args.map(arg => this.compileToGLSL(arg, env, instanceOutputs, localScope));
        return this.compileFunctionCall(name, argCodes);
      },

      inst(StrandAccessExpr, _, _), (base, out) => {
        const baseName = base.name;
        const key = `${baseName}@${out}`;
        if (baseName === 'me') {
          return match(out,
            'x', () => 'v_texCoord.x',
            'y', () => 'v_texCoord.y',
            'abstime', () => 'u_abstime',
            'absframe', () => 'u_absframe',
            'time', () => 'u_time',
            'frame', () => 'u_frame',
            'width', () => 'u_resolution.x',
            'height', () => 'u_resolution.y',
            'fps', () => 'u_fps',
            'loop', () => 'u_loop',
            'bpm', () => 'u_bpm',
            'beat', () => 'u_beat',
            'measure', () => 'u_measure',
            _, (n) => '0.0'
          );
        }

        // Check if this is a cache instance
        if (this.caches.has(baseName)) {
          const cacheInfo = this.caches.get(baseName);

          if (out === 'k') {
            // @k strand - temporal index (defaults to 0 = most recent)
            return '0.0';
          } else {
            // @r, @g, @b, @a or other spatial strand - sample from cache texture
            // Map strand name to component
            let component = '.r';
            if (out === 'r' || out === 'red') component = '.r';
            else if (out === 'g' || out === 'green') component = '.g';
            else if (out === 'b' || out === 'blue') component = '.b';
            else if (out === 'a' || out === 'alpha') component = '.a';

            // Layer index: (writeptr - 1 + 0 + size*100) % size = most recent
            const layerCalc = `mod(float(u_cache_${baseName}_writeptr - 1 + ${cacheInfo.size} * 100), float(${cacheInfo.size}))`;
            return `texture(${cacheInfo.uniformName}, vec3(v_texCoord, ${layerCalc}))${component}`;
          }
        }

        if (env.instances && env.instances.has(baseName)) {
          const instance = env.instances.get(baseName);
          if (instance.kind === 'instance' && instance.outs && instance.outs[out]) {
            const strand = instance.outs[out];
            if (strand.kind === 'strand' && strand.name) {
              return `u_param_${strand.name}`;
            }
          }
        }

        return instanceOutputs[key] || instanceOutputs[baseName] || '0.0';
      },

      inst(StrandRemapExpr, _, _, _), (base, strand, mappings) => {
        return this.compileStrandRemapToGLSL(node, env, instanceOutputs, localScope);
      },

      inst(VarExpr, _), (name) => {
        return localScope[name] || instanceOutputs[name] || '0.0';
      },

      inst(TupleExpr, _), (items) => {
        if (items.length === 0) return '0.0';
        return this.compileToGLSL(items[0], env, instanceOutputs, localScope);
      },

      inst(IndexExpr, _, _), (base, index) => {
        const baseCode = this.compileToGLSL(base, env, instanceOutputs, localScope);
        const indexCode = this.compileToGLSL(index, env, instanceOutputs, localScope);

        // For vectors, use swizzling
        if (indexCode === '0.0' || indexCode === '0') return `${baseCode}.x`;
        if (indexCode === '1.0' || indexCode === '1') return `${baseCode}.y`;
        if (indexCode === '2.0' || indexCode === '2') return `${baseCode}.z`;
        if (indexCode === '3.0' || indexCode === '3') return `${baseCode}.w`;

        return `${baseCode}.x`;
      },

      _, (n) => {
        // Fallback to plain object handling
        if (node && typeof node === 'object' && node.type) {
          return this.compileObjectToGLSL(node, env, instanceOutputs, localScope);
        }
        this.warn(`Unhandled node:`, node);
        return '0.0';
      }
    );

    return result;
  }

  compileObjectToGLSL(node, env, instanceOutputs, localScope) {
    const nodeType = node.type;

    switch(nodeType) {
      case 'Num':
        const numValue = node.v;
        return numValue.toString() + (Number.isInteger(numValue) ? '.0' : '');

      case 'Me':
        return match(node.field,
          'x', () => 'v_texCoord.x',
          'y', () => 'v_texCoord.y',
          'time', () => 'u_time',
          'frame', () => 'u_frame',
          'abstime', () => 'u_abstime',
          'absframe', () => 'u_absframe',
          'width', () => 'u_resolution.x',
          'height', () => 'u_resolution.y',
          'fps', () => 'u_fps',
          'loop', () => 'u_loop',
          'bpm', () => 'u_bpm',
          'beat', () => 'u_beat',
          'measure', () => 'u_measure',
          _, (n) => '0.0'
        );

      case 'Mouse':
        return node.field === 'x' ? 'u_mouse.x' : node.field === 'y' ? 'u_mouse.y' : '0.0';

      case 'Var':
        return localScope[node.name] || instanceOutputs[node.name] || '0.0';

      case 'StrandAccess':
        const baseName = typeof node.base === 'string' ? node.base : node.base.name;
        const outName = typeof node.out === 'string' ? node.out : node.out.name;
        const key = `${baseName}@${outName}`;
        return instanceOutputs[key] || '0.0';

      case 'Bin':
        const left = this.compileToGLSL(node.left, env, instanceOutputs, localScope);
        const right = this.compileToGLSL(node.right, env, instanceOutputs, localScope);

        return match(node.op,
          '+', () => `(${left} + ${right})`,
          '-', () => `(${left} - ${right})`,
          '*', () => `(${left} * ${right})`,
          '/', () => `(${left} / max(${right}, 0.000001))`,
          _, (n) => '0.0'
        );

      case 'Call':
        const args = node.args.map(arg => this.compileToGLSL(arg, env, instanceOutputs, localScope));
        return this.compileFunctionCall(node.name, args);

      default:
        return '0.0';
    }
  }

  compileFunctionCall(name, argCodes) {
    // Check for user-defined spindles first
    if (this.env.spindles.has(name)) {
      const spindleDef = this.env.spindles.get(name);
      if (this.canCompileSpindleToGLSL(spindleDef)) {
        return `spindle_${name}(${argCodes.join(', ')})`;
      }
    }

    const mathFn = this.getMathFunction(name);
    if (mathFn) {
      return `${mathFn}(${argCodes.join(', ')})`;
    }

    return match(name,
      'clamp', () => {
        if (argCodes.length === 3) {
          return `clamp(${argCodes[0]}, ${argCodes[1]}, ${argCodes[2]})`;
        }
        return `clamp(${argCodes[0]}, 0.0, 1.0)`;
      },
      'noise', () => argCodes.length >= 3
        ? `noise3(${argCodes[0]} * 3.1, ${argCodes[1]} * 3.1, ${argCodes[2]} * 0.5)`
        : '0.0',
      'mix', () => argCodes.length >= 3
        ? `mix(${argCodes[0]}, ${argCodes[1]}, ${argCodes[2]})`
        : argCodes.length === 2 ? `mix(${argCodes[0]}, ${argCodes[1]}, 0.5)` : '0.0',
      'lerp', () => argCodes.length >= 3
        ? `mix(${argCodes[0]}, ${argCodes[1]}, ${argCodes[2]})`
        : '0.0',
      'smoothstep', () => argCodes.length >= 3
        ? `smoothstep(${argCodes[0]}, ${argCodes[1]}, ${argCodes[2]})`
        : '0.0',
      'step', () => argCodes.length >= 2
        ? `step(${argCodes[0]}, ${argCodes[1]})`
        : '0.0',
      'fract', () => argCodes[0] ? `fract(${argCodes[0]})` : '0.0',
      'sign', () => argCodes[0] ? `sign(${argCodes[0]})` : '0.0',
      'length', () => argCodes.length === 2
        ? `length(vec2(${argCodes[0]}, ${argCodes[1]}))`
        : argCodes[0] ? `abs(${argCodes[0]})` : '0.0',
      'distance', () => argCodes.length === 4
        ? `distance(vec2(${argCodes[0]}, ${argCodes[1]}), vec2(${argCodes[2]}, ${argCodes[3]}))`
        : '0.0',
      'normalize', () => argCodes.length === 3
        ? `((${argCodes[0]} - ${argCodes[1]}) / max(${argCodes[2]} - ${argCodes[1]}, 0.000001))`
        : argCodes[0] || '0.0',
      'inverse', () => argCodes[0] ? `(1.0 - ${argCodes[0]})` : '1.0',
      'invert', () => argCodes[0] ? `(1.0 - ${argCodes[0]})` : '1.0',
      'threshold', () => argCodes.length >= 2
        ? `(${argCodes[0]} > ${argCodes[1]} ? 1.0 : 0.0)`
        : argCodes[0] ? `(${argCodes[0]} > 0.5 ? 1.0 : 0.0)` : '0.0',
      'saturate', () => argCodes[0] ? `clamp(${argCodes[0]}, 0.0, 1.0)` : '0.0',
      'reflect', () => argCodes.length >= 2
        ? `reflect(${argCodes[0]}, ${argCodes[1]})`
        : '0.0',
      'refract', () => argCodes.length >= 3
        ? `refract(${argCodes[0]}, ${argCodes[1]}, ${argCodes[2]})`
        : '0.0',
      'dot', () => argCodes.length >= 4
        ? `dot(vec2(${argCodes[0]}, ${argCodes[1]}), vec2(${argCodes[2]}, ${argCodes[3]}))`
        : argCodes.length >= 2 ? `(${argCodes[0]} * ${argCodes[1]})` : '0.0',
      'cross', () => argCodes.length >= 4
        ? `(${argCodes[0]} * ${argCodes[3]} - ${argCodes[1]} * ${argCodes[2]})`
        : '0.0',
      _, (n) => '0.0'
    );
  }

  getMathFunction(name) {
    const MAP = {
      sin: 'sin', cos: 'cos', tan: 'tan',
      sqrt: 'sqrt', abs: 'abs', exp: 'exp', log: 'log',
      min: 'min', max: 'max', floor: 'floor',
      ceil: 'ceil', round: 'floor',  // GLSL doesn't have round
      atan2: 'atan', pow: 'pow', mod: 'mod',
      degrees: 'degrees', radians: 'radians',
      asin: 'asin', acos: 'acos', atan: 'atan',
      sinh: 'sinh', cosh: 'cosh', tanh: 'tanh'
    };
    return MAP[name];
  }

  // ===== Spindle Compilation =====

  canCompileSpindleToGLSL(spindleDef) {
    if (!spindleDef || !spindleDef.body || !spindleDef.body.body) {
      console.log('[WebGL] Spindle cannot compile: missing body');
      return false;
    }

    // Check each statement in spindle body
    for (const stmt of spindleDef.body.body) {
      if (stmt.type !== 'Let' && stmt.type !== 'LetBinding' && stmt.type !== 'Assign' && stmt.type !== 'Assignment') {
        console.log('[WebGL] Spindle cannot compile: unsupported statement type:', stmt.type);
        return false;
      }

      if (!this.canCompileExpressionToGLSL(stmt.expr)) {
        console.log('[WebGL] Spindle cannot compile: expression not supported:', stmt.expr);
        return false;
      }
    }

    console.log('[WebGL] Spindle CAN compile to GLSL:', spindleDef.name);
    return true;
  }

  canCompileExpressionToGLSL(expr) {
    if (!expr) return false;

    switch (expr.type) {
      case 'Num':
      case 'Me':
      case 'Mouse':
      case 'Var':
        return true;

      case 'Unary':
        return this.canCompileExpressionToGLSL(expr.expr);

      case 'Bin':
        return this.canCompileExpressionToGLSL(expr.left) &&
               this.canCompileExpressionToGLSL(expr.right);

      case 'If':
        return this.canCompileExpressionToGLSL(expr.condition) &&
               this.canCompileExpressionToGLSL(expr.thenExpr) &&
               this.canCompileExpressionToGLSL(expr.elseExpr);

      case 'Call':
        // Only allow built-in mathematical functions
        const supportedFunctions = [
          'sin', 'cos', 'tan', 'sqrt', 'abs', 'exp', 'log',
          'min', 'max', 'floor', 'ceil', 'round', 'atan2',
          'clamp', 'length', 'distance', 'normalize', 'noise',
          'mix', 'lerp', 'smoothstep', 'step', 'fract', 'sign', 'pow', 'mod'
        ];
        if (!supportedFunctions.includes(expr.name)) {
          return false;
        }
        return expr.args.every(arg => this.canCompileExpressionToGLSL(arg));

      case 'StrandAccess':
        // Allow me@ and mouse@ since they're environment variables
        const baseName = expr.base?.name || expr.base;
        if (baseName === 'me' || baseName === 'mouse') {
          return true;
        }
        return false; // Can't access other strands in spindle functions

      default:
        return false;
    }
  }

  generateSpindleGLSL(spindleDef, paramMap = {}) {
    const functionName = `spindle_${spindleDef.name}`;
    let params = Array.isArray(spindleDef.inputs) ? spindleDef.inputs : (Array.isArray(spindleDef.params) ? spindleDef.params : []);
    const outputs = spindleDef.outputs || spindleDef.outs || [];

    // Flatten params if nested
    if (params.length === 1 && Array.isArray(params[0])) {
      params = params[0];
    }

    const glslParams = params.map(param => `float ${param}`).join(', ');

    // For single output
    if (outputs.length === 1) {
      const outputVar = outputs[0];
      let functionBody = '';
      let outputAssigned = false;

      const localParamMap = { ...paramMap };
      for (const param of params) {
        localParamMap[param] = param;
      }

      for (const stmt of spindleDef.body.body) {
        if (stmt.type === 'Let' || stmt.type === 'LetBinding') {
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, {}, localParamMap);
          functionBody += `    float ${stmt.name} = ${glslExpr};\n`;
          localParamMap[stmt.name] = stmt.name;
        } else if ((stmt.type === 'Assign' || stmt.type === 'Assignment') && stmt.isOutput && stmt.name === outputVar) {
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, {}, localParamMap);
          if (stmt.op === '=') {
            functionBody += `    return ${glslExpr};\n`;
            outputAssigned = true;
          }
        } else if ((stmt.type === 'Assign' || stmt.type === 'Assignment') && !stmt.isOutput) {
          // Local variable assignment
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, {}, localParamMap);
          functionBody += `    float ${stmt.name} = ${glslExpr};\n`;
          localParamMap[stmt.name] = stmt.name;
        }
      }

      if (!outputAssigned) {
        functionBody += `    return 0.0;\n`;
      }

      return `float ${functionName}(${glslParams}) {\n${functionBody}}`;
    }

    // Multiple outputs - generate separate functions
    const functions = [];
    for (let i = 0; i < outputs.length; i++) {
      const outputVar = outputs[i];
      const outputFunctionName = `${functionName}_${outputVar}`;
      let functionBody = '';
      let outputAssigned = false;

      const localParamMap = { ...paramMap };
      for (const param of params) {
        localParamMap[param] = param;
      }

      for (const stmt of spindleDef.body.body) {
        if (stmt.type === 'Let' || stmt.type === 'LetBinding') {
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, {}, localParamMap);
          functionBody += `    float ${stmt.name} = ${glslExpr};\n`;
          localParamMap[stmt.name] = stmt.name;
        } else if ((stmt.type === 'Assign' || stmt.type === 'Assignment') && stmt.isOutput && stmt.name === outputVar) {
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, {}, localParamMap);
          if (stmt.op === '=') {
            functionBody += `    return ${glslExpr};\n`;
            outputAssigned = true;
          }
        } else if ((stmt.type === 'Assign' || stmt.type === 'Assignment') && !stmt.isOutput) {
          // Local variable assignment
          const glslExpr = this.compileToGLSL(stmt.expr, this.env, {}, localParamMap);
          functionBody += `    float ${stmt.name} = ${glslExpr};\n`;
          localParamMap[stmt.name] = stmt.name;
        }
      }

      if (!outputAssigned) {
        functionBody += `    return 0.0;\n`;
      }

      functions.push(`float ${outputFunctionName}(${glslParams}) {\n${functionBody}}`);
    }
    return functions.join('\n\n');
  }

  compileSpindleToGLSL(stmt, glslCode, instanceOutputs) {
    const spindleName = stmt.callee;
    const args = stmt.args;

    // Check if this is a user-defined spindle
    const spindleDef = this.env.spindles.get(spindleName);
    if (spindleDef && this.canCompileSpindleToGLSL(spindleDef)) {
      return this.compileUserSpindleToGLSL(stmt, spindleDef, glslCode, instanceOutputs);
    }

    // Handle built-in spindles
    if (spindleName === 'circle') {
      if (args.length >= 5) {
        const x = this.compileToGLSL(args[0], this.env, instanceOutputs, {});
        const y = this.compileToGLSL(args[1], this.env, instanceOutputs, {});
        const cx = this.compileToGLSL(args[2], this.env, instanceOutputs, {});
        const cy = this.compileToGLSL(args[3], this.env, instanceOutputs, {});
        const rad = this.compileToGLSL(args[4], this.env, instanceOutputs, {});

        for (const output of stmt.outs) {
          const outName = typeof output === 'string' ? output : output.name;
          const varName = `${stmt.inst}_${outName}`;
          glslCode.push(`        float dist_${varName} = distance(vec2(${x}, ${y}), vec2(${cx}, ${cy}));`);
          glslCode.push(`        float ${varName} = (dist_${varName} < ${rad}) ? 1.0 : 0.0;`);
          instanceOutputs[`${stmt.inst}@${outName}`] = varName;
        }
        return true;
      }
    }
    else if (spindleName === 'noise') {
      const x = args[0] ? this.compileToGLSL(args[0], this.env, instanceOutputs, {}) : 'uv.x';
      const y = args[1] ? this.compileToGLSL(args[1], this.env, instanceOutputs, {}) : 'uv.y';
      const t = args[2] ? this.compileToGLSL(args[2], this.env, instanceOutputs, {}) : 'u_time';

      for (const output of stmt.outs) {
        const outName = typeof output === 'string' ? output : output.name;
        const varName = `${stmt.inst}_${outName}`;
        glslCode.push(`        float ${varName} = noise3(${x} * 3.1, ${y} * 3.1, ${t} * 0.5);`);
        instanceOutputs[`${stmt.inst}@${outName}`] = varName;
      }
      return true;
    }

    this.warn(`Cannot compile spindle '${spindleName}' to GLSL`);
    return false;
  }

  compileUserSpindleToGLSL(stmt, spindleDef, glslCode, instanceOutputs) {
    const spindleName = stmt.callee;
    const args = stmt.args;
    const outputs = spindleDef.outputs || spindleDef.outs || [];

    console.log('[WebGL] Compiling user spindle:', spindleName, 'args:', args, 'outputs:', outputs);

    const compiledArgs = args.map(arg => this.compileToGLSL(arg, this.env, instanceOutputs, {}));
    console.log('[WebGL] Compiled args:', compiledArgs);

    if (outputs.length === 1) {
      const functionName = `spindle_${spindleName}`;

      for (const output of stmt.outs) {
        const outName = typeof output === 'string' ? output : output.name;
        const varName = `${stmt.inst}_${outName}`;
        const functionCall = `${functionName}(${compiledArgs.join(', ')})`;

        console.log('[WebGL] Generated GLSL:', `float ${varName} = ${functionCall};`);
        glslCode.push(`        float ${varName} = ${functionCall};`);
        instanceOutputs[`${stmt.inst}@${outName}`] = varName;
      }
    } else {
      // Multiple outputs
      for (let i = 0; i < stmt.outs.length && i < outputs.length; i++) {
        const output = stmt.outs[i];
        const outName = typeof output === 'string' ? output : output.name;
        const spindleOutput = outputs[i];
        const varName = `${stmt.inst}_${outName}`;
        const functionName = `spindle_${spindleName}_${spindleOutput}`;
        const functionCall = `${functionName}(${compiledArgs.join(', ')})`;

        glslCode.push(`        float ${varName} = ${functionCall};`);
        instanceOutputs[`${stmt.inst}@${outName}`] = varName;
      }
    }

    return true;
  }

  // ===== StrandRemap Support =====

  normalizeTextureCoordinate(coord) {
    // v_texCoord components are already normalized [0,1]
    if (coord === 'v_texCoord.x' || coord === 'v_texCoord.y') {
      return coord;
    }

    // Time-based coordinates need wrapping
    if (coord.includes('u_time') || coord.includes('u_frame') ||
        coord.includes('u_abstime') || coord.includes('u_absframe')) {
      return `mod(${coord}, 1.0)`;
    }

    // Check if already normalized
    if (coord.includes('/') || coord.includes('mod(')) {
      return coord;
    }

    // For pixel coordinates, normalize by resolution
    if (coord.includes('u_resolution') || coord.match(/^\d+\.?\d*$/)) {
      return `(${coord} / u_resolution.x)`;
    }

    return coord;
  }

  compileStrandRemapDirect(stmt, glslCode, instanceOutputs, globalScope) {
    const remapExpr = stmt.expr;
    const baseName = remapExpr.base?.name || remapExpr.base;
    const strandName = remapExpr.strand?.name || remapExpr.strand;
    const baseKey = `${baseName}@${strandName}`;

    // Compile coordinate expressions
    const coords = remapExpr.coordinates.map(coord =>
      this.compileToGLSL(coord, this.env, instanceOutputs, globalScope)
    );

    for (let i = 0; i < stmt.outs.length; i++) {
      const outputName = stmt.outs[i];
      const varName = `${stmt.name}_${outputName}`;

      // Check if source is texture
      const textureInfo = this.textures.get(baseName);
      if (textureInfo) {
        const remappedX = this.normalizeTextureCoordinate(coords[0] || 'v_texCoord.x');
        const remappedY = this.normalizeTextureCoordinate(coords[1] || 'v_texCoord.y');

        let component = '.r';
        if (strandName === 'r' || strandName === 'red') component = '.r';
        else if (strandName === 'g' || strandName === 'green') component = '.g';
        else if (strandName === 'b' || strandName === 'blue') component = '.b';
        else if (strandName === 'a' || strandName === 'alpha') component = '.a';

        glslCode.push(`        float ${varName} = ${this.getTextureFunctionName()}(${textureInfo.uniformName}, vec2(${remappedX}, ${remappedY}))${component};`);
      } else {
        const sourceVar = instanceOutputs[baseKey];
        if (sourceVar) {
          glslCode.push(`        float ${varName} = ${sourceVar};`);
        } else {
          glslCode.push(`        float ${varName} = 0.0;`);
        }
      }

      instanceOutputs[`${stmt.name}@${outputName}`] = varName;
      globalScope[varName] = varName;
      if (stmt.outs.length === 1) {
        instanceOutputs[stmt.name] = varName;
      }
    }
  }

  compileStrandRemapToGLSL(node, env, instanceOutputs, localScope) {
    const baseName = node.base?.name || node.base;
    const strandName = node.strand?.name || node.strand;
    const baseKey = `${baseName}@${strandName}`;

    // node.mappings is array of {source: expr, target: expr}
    // Syntax: source ~ target means "source expression gets mapped to target coordinate"
    // So img@r(me@y ~ me@x, test@t ~ me@y) means:
    //   - me@y gets mapped to me@x position → x-coordinate uses me@y value
    //   - test@t gets mapped to me@y position → y-coordinate uses test@t value

    // Special handling for cache remapping: spatial and/or temporal
    if (this.caches.has(baseName) && strandName !== 'k') {
      const cacheInfo = this.caches.get(baseName);
      let kOffset = '0.0';
      let remappedX = 'v_texCoord.x';
      let remappedY = 'v_texCoord.y';

      // Check mappings for both temporal (cached@k) and spatial (me@x, me@y) remapping
      for (const mapping of node.mappings) {
        const sourceCode = this.compileToGLSL(mapping.source, env, instanceOutputs, localScope);
        const targetCode = this.compileToGLSL(mapping.target, env, instanceOutputs, localScope);

        // Temporal remapping: if source is cached@k, use target as k_offset
        if (sourceCode === '0.0' && mapping.source.type === 'StrandAccess' &&
            mapping.source.base.name === baseName && mapping.source.out === 'k') {
          kOffset = targetCode;
        }
        // Spatial remapping: if source is me@x, replace x-coordinate with target
        else if (sourceCode === 'v_texCoord.x') {
          remappedX = targetCode;
        }
        // Spatial remapping: if source is me@y, replace y-coordinate with target
        else if (sourceCode === 'v_texCoord.y') {
          remappedY = targetCode;
        }
      }

      // Normalize spatial coordinates for texture sampling
      const normalizedX = this.normalizeTextureCoordinate(remappedX);
      const normalizedY = this.normalizeTextureCoordinate(remappedY);

      // Layer calculation with temporal offset
      // writeptr-1 gives most recent, writeptr-1+k_offset shifts in time
      const layerCalc = `mod(float(u_cache_${baseName}_writeptr - 1) + (${kOffset}) + float(${cacheInfo.size} * 100), float(${cacheInfo.size}))`;

      // Map strand name to component
      let component = '.r';
      if (strandName === 'r' || strandName === 'red') component = '.r';
      else if (strandName === 'g' || strandName === 'green') component = '.g';
      else if (strandName === 'b' || strandName === 'blue') component = '.b';
      else if (strandName === 'a' || strandName === 'alpha') component = '.a';

      return `texture(${cacheInfo.uniformName}, vec3(${normalizedX}, ${normalizedY}, ${layerCalc}))${component}`;
    }

    // Regular spatial remapping for non-cache instances
    let remappedX = 'v_texCoord.x';
    let remappedY = 'v_texCoord.y';

    for (const mapping of node.mappings) {
      const sourceCode = this.compileToGLSL(mapping.source, env, instanceOutputs, localScope);
      const targetCode = this.compileToGLSL(mapping.target, env, instanceOutputs, localScope);

      // If SOURCE is me@x (v_texCoord.x), replace x-coordinate with TARGET
      if (sourceCode === 'v_texCoord.x') {
        remappedX = targetCode;
      }
      // If SOURCE is me@y (v_texCoord.y), replace y-coordinate with TARGET
      else if (sourceCode === 'v_texCoord.y') {
        remappedY = targetCode;
      }
    }

    // Check if source is texture
    const textureInfo = this.textures.get(baseName);
    if (textureInfo) {
      let component = '.r';
      if (strandName === 'r' || strandName === 'red') component = '.r';
      else if (strandName === 'g' || strandName === 'green') component = '.g';
      else if (strandName === 'b' || strandName === 'blue') component = '.b';
      else if (strandName === 'a' || strandName === 'alpha') component = '.a';

      const normalizedX = this.normalizeTextureCoordinate(remappedX);
      const normalizedY = this.normalizeTextureCoordinate(remappedY);
      return `${this.getTextureFunctionName()}(${textureInfo.uniformName}, vec2(${normalizedX}, ${normalizedY}))${component}`;
    }

    // Check for computed source
    const sourceVar = instanceOutputs[baseKey];
    if (sourceVar) {
      return sourceVar;
    }

    this.warn(`Source strand not found for remapping: ${baseKey}`);
    return '0.0';
  }

  // ===== Texture Loading =====

  loadTexture(url, instName) {
    if (this.textures.has(instName)) {
      return this.textures.get(instName);
    }

    if (!this.gl) {
      this.error('Cannot load texture - WebGL context is null');
      return null;
    }

    const lower = url.toLowerCase();
    const isVideo = lower.endsWith('.mp4') || lower.endsWith('.webm') || lower.endsWith('.ogg') || lower.endsWith('.mov');

    if (isVideo) {
      return this.loadVideoTexture(url, instName);
    }

    const gl = this.gl;
    const texture = gl.createTexture();
    const textureUnit = this.textureCounter++;

    gl.activeTexture(gl.TEXTURE0 + textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    // Placeholder while loading
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                  new Uint8Array([128, 128, 128, 255]));

    // Check if Sampler already loaded this image (dual-storage)
    let instance = this.env.instances?.get(instName);
    let sampler = instance?.sampler;

    // If no instance exists yet, create one
    if (!instance) {
      instance = {
        name: instName,
        kind: 'instance',
        outs: {}
      };
      if (!this.env.instances) {
        this.env.instances = new Map();
      }
      this.env.instances.set(instName, instance);
    }

    if (sampler && sampler.image && sampler.ready) {
      // Reuse existing image from Sampler
      this.log(`Using existing Sampler image for GPU texture: ${url}`);
      gl.activeTexture(gl.TEXTURE0 + textureUnit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, sampler.image);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

      // Store GPU texture reference in Sampler
      sampler.gpuTexture = texture;
      sampler.textureUnit = textureUnit;

      const textureInfo = {
        texture,
        unit: textureUnit,
        uniformName: `u_texture${textureUnit}`,
        loaded: true
      };

      this.textures.set(instName, textureInfo);
      return textureInfo;
    }

    // Load new image and create Sampler for CPU access
    const image = new Image();
    image.crossOrigin = 'anonymous';

    // Dynamically import Sampler (lazy load)
    const createSamplerForImage = async (img) => {
      const { Sampler } = await import('../runtime/sampler.js');
      const newSampler = new Sampler();
      newSampler.kind = 'image';
      newSampler.image = img;
      newSampler.width = img.width;
      newSampler.height = img.height;
      newSampler.off.width = img.width;
      newSampler.off.height = img.height;
      newSampler.processImage();

      // Store GPU texture reference
      newSampler.gpuTexture = texture;
      newSampler.textureUnit = textureUnit;

      return newSampler;
    };

    image.onload = async () => {
      gl.activeTexture(gl.TEXTURE0 + textureUnit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.log(`Loaded texture: ${url} on unit ${textureUnit}`);

      // Create Sampler for CPU access (for cross-context usage)
      if (!sampler) {
        try {
          sampler = await createSamplerForImage(image);
          instance.sampler = sampler;
          this.log(`Created Sampler for CPU access: ${url}`);
        } catch (error) {
          this.error(`Failed to create Sampler:`, error);
        }
      } else {
        // Store GPU texture reference in existing Sampler
        sampler.gpuTexture = texture;
        sampler.textureUnit = textureUnit;
      }
    };
    image.onerror = () => {
      this.error(`Failed to load texture: ${url}`);
    };
    image.src = url;

    const textureInfo = {
      texture,
      unit: textureUnit,
      uniformName: `u_texture${textureUnit}`,
      loaded: false
    };

    this.textures.set(instName, textureInfo);
    return textureInfo;
  }

  loadVideoTexture(url, instName) {
    const gl = this.gl;
    const texture = gl.createTexture();
    const textureUnit = this.textureCounter++;

    gl.activeTexture(gl.TEXTURE0 + textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    // Placeholder while loading
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                  new Uint8Array([128, 128, 128, 255]));

    const video = document.createElement('video');
    video.crossOrigin = 'anonymous';
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;
    video.preload = 'auto';

    video.addEventListener('loadeddata', () => {
      gl.activeTexture(gl.TEXTURE0 + textureUnit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.log(`Video loaded: ${url}`);
      video.play().catch(() => {});
    });

    video.addEventListener('error', (e) => {
      this.error(`Failed to load video: ${url}`, e);
    });

    video.src = url;

    // Try to play on user interaction if autoplay blocked
    const playOnInteraction = () => {
      if (video.paused) {
        video.play().catch(() => {});
      }
    };
    document.addEventListener('click', playOnInteraction, { once: true });

    const textureInfo = {
      texture,
      unit: textureUnit,
      uniformName: `u_texture${textureUnit}`,
      loaded: false,
      isVideo: true,
      videoElement: video
    };

    this.textures.set(instName, textureInfo);
    return textureInfo;
  }

  loadCameraTexture(instName) {
    console.log('[WebGL] loadCameraTexture called for:', instName);
    if (this.textures.has(instName)) {
      console.log('[WebGL] Texture already exists, returning cached version');
      return this.textures.get(instName);
    }

    const gl = this.gl;
    const texture = gl.createTexture();
    const textureUnit = this.textureCounter++;
    console.log('[WebGL] Created texture unit:', textureUnit);

    gl.activeTexture(gl.TEXTURE0 + textureUnit);
    gl.bindTexture(gl.TEXTURE_2D, texture);

    // Placeholder while loading
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                  new Uint8Array([128, 128, 128, 255]));

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.autoplay = true;

    // Request camera access
    navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    }).then(stream => {
      video.srcObject = stream;

      video.addEventListener('loadedmetadata', () => {
        video.play().then(() => {
          gl.activeTexture(gl.TEXTURE0 + textureUnit);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
          this.log(`Camera loaded successfully on unit ${textureUnit}`);
        }).catch(err => {
          this.error('Failed to play camera stream:', err);
        });
      });
    }).catch(err => {
      this.error('Failed to access camera:', err);
    });

    const textureInfo = {
      texture,
      unit: textureUnit,
      uniformName: `u_texture${textureUnit}`,
      loaded: false,
      isVideo: true,
      videoElement: video
    };

    this.textures.set(instName, textureInfo);
    return textureInfo;
  }

  // ===== Cache Storage for Feedback Loops =====

  initCacheStorage(instName, cacheSize, sourceExpr, triggerExpr) {
    if (this.caches.has(instName)) {
      return this.caches.get(instName);
    }

    if (!this.gl) {
      this.error('Cannot initialize cache - WebGL context is null');
      return null;
    }

    if (!this.isWebGL2) {
      this.error(`Cannot initialize cache "${instName}" - cache() requires WebGL2 (TEXTURE_2D_ARRAY support)`);
      this.error('Your browser or hardware may not support WebGL2');
      return null;
    }

    // Normalize sourceExpr to array for multi-channel support
    const sourceExprs = Array.isArray(sourceExpr) ? sourceExpr : [sourceExpr];

    const gl = this.gl;
    const width = this.canvas.width || this.env.resW;
    const height = this.canvas.height || this.env.resH;

    // Create 2D texture array for cache storage
    const texture = gl.createTexture();
    const textureUnit = this.textureCounter++;

    gl.activeTexture(gl.TEXTURE0 + textureUnit);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture);

    // Allocate storage for all cache layers
    gl.texImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,                    // mip level
      gl.RGBA,              // internal format
      width,
      height,
      cacheSize,            // number of layers
      0,                    // border
      gl.RGBA,              // format
      gl.UNSIGNED_BYTE,     // type
      null                  // data (null = allocate but don't fill)
    );

    // Set texture parameters
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // Create framebuffer for rendering to cache layers
    const framebuffer = gl.createFramebuffer();
    this.cacheFramebuffers.set(instName, framebuffer);

    const cacheInfo = {
      texture,
      framebuffer,
      unit: textureUnit,
      uniformName: `u_cache_${instName}`,
      writeptr: 0,
      filled: 0,
      size: cacheSize,
      sourceExprs,  // Now an array of source expressions
      triggerExpr,
      width,
      height
    };

    this.caches.set(instName, cacheInfo);
    return cacheInfo;
  }

  // ===== Shader Utilities =====

  compileShader(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);

    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader);
      const typeName = type === gl.VERTEX_SHADER ? 'vertex' : 'fragment';
      this.error(`${typeName} shader compilation error: ${info}`);
      gl.deleteShader(shader);
      return null;
    }

    return shader;
  }

  createProgram(vertexSource, fragmentSource) {
    const gl = this.gl;
    const vertexShader = this.compileShader(gl.VERTEX_SHADER, vertexSource);
    const fragmentShader = this.compileShader(gl.FRAGMENT_SHADER, fragmentSource);

    if (!vertexShader || !fragmentShader) return null;

    const program = gl.createProgram();
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      this.error(`Program link error: ${gl.getProgramInfoLog(program)}`);
      return null;
    }

    return program;
  }
}