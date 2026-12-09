class PipelineError extends Error {
  constructor(code, status = 500) { super(code); this.code = code; this.status = status; }
}
module.exports = { PipelineError };
