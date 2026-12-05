export class TelephortApiError extends Error {
    status;
    body;
    name = 'TelephortApiError';
    constructor(message, status, body) {
        super(message);
        this.status = status;
        this.body = body;
    }
}
export class TelephortAutomationError extends Error {
    code;
    causeValue;
    name = 'TelephortAutomationError';
    constructor(message, code = 'automation_error', causeValue) {
        super(message);
        this.code = code;
        this.causeValue = causeValue;
    }
}
//# sourceMappingURL=errors.js.map