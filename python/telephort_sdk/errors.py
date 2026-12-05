class TelephortApiError(RuntimeError):
    def __init__(self, message: str, status: int, body=None):
        super().__init__(message)
        self.status = status
        self.body = body


class TelephortAutomationError(RuntimeError):
    def __init__(self, message: str, code: str = "automation_error", cause=None):
        super().__init__(message)
        self.code = code
        self.cause = cause
