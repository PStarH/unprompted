export class ConnectorError extends Error {
  constructor(message, { connectorId = null, status = null, retryable = false, timeout = false } = {}) {
    super(message);
    this.name = 'ConnectorError';
    this.connectorId = connectorId;
    this.status = status;
    this.retryable = retryable;
    this.timeout = timeout;
  }
}
