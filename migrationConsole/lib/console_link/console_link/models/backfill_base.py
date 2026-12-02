from abc import ABC, abstractmethod
from datetime import datetime
from enum import Enum
from pydantic import BaseModel, Field, field_validator, field_serializer
from typing import Dict, List, Optional, Tuple

from console_link.models.schema_tools import contains_one_of
from console_link.models.step_state import StepStateWithPause
from console_link.models.command_result import CommandResult

from cerberus import Validator

SCHEMA = {
    "backfill": {
        "type": "dict",
        "schema": {
            "opensearch_ingestion": {"type": "dict"},
            "reindex_from_snapshot": {"type": "dict"},
        },
        "check_with": contains_one_of({"opensearch_ingestion", "reindex_from_snapshot"})
    }
}


BackfillStatus = Enum("BackfillStatus", ["NOT_STARTED", "STARTING", "RUNNING", "TERMINATING", "STOPPED", "FAILED",
                                         "PAUSED"])


class Backfill(ABC):
    """
    Interface for backfilling data from a source to target cluster.
    """

    def __init__(self, config: Dict) -> None:
        v = Validator(SCHEMA)
        self.config = config
        if not v.validate({"backfill": self.config}):
            raise ValueError("Invalid config file for backfill", v.errors)

    @abstractmethod
    def create(self, *args, **kwargs) -> CommandResult[str]:
        """If necessary, create/deploy the backfill mechanism iteslf. After create succesfully completes,
        the backfill should be ready to start."""
        pass

    @abstractmethod
    def start(self, *args, **kwargs) -> CommandResult[str]:
        """Begin running the backfill. After running start, the user should be able to assume that--barring exceptions
        or failures--their data will begin moving to the target cluster."""
        pass

    @abstractmethod
    def pause(self, *args, **kwargs) -> CommandResult[str]:
        """Pause the backfill. This backfill should be resumable afterwards by invoking `start`."""
        pass

    @abstractmethod
    def stop(self, *args, **kwargs) -> CommandResult[str]:
        """Stop the backfill. This does not make guarantees about resumeability."""
        pass

    @abstractmethod
    def get_status(self, *args, **kwargs) -> CommandResult[Tuple[BackfillStatus, str]]:
        """Return a status"""
        pass

    @abstractmethod
    def scale(self, units: int, *args, **kwargs) -> CommandResult[str]:
        pass

    @abstractmethod
    def archive(self, *args, **kwargs) -> CommandResult[str]:
        """Archive the backfill operation.  Should return the information required to resume the backfill operations.
        Should fail if there are currently running operations."""
        pass

    @abstractmethod
    def build_backfill_status(self, has_failed_documents: Optional[bool] = None) -> BackfillStatus:
        pass

    def describe(self) -> Dict:
        return self.config


class ShardFailedDocuments(BaseModel):
    """Documents a shard's committed work items gave up on."""
    index: str
    shard: int
    non_retryable: int
    retries_exhausted: int


class BackfillOverallStatus(BaseModel):
    status: StepStateWithPause
    percentage_completed: float
    eta_ms: Optional[float] = None
    started: Optional[datetime] = Field(
        default=None,
        description="Start time in ISO 8601 format",
        json_schema_extra={"format": "date-time"}
    )
    finished: Optional[datetime] = Field(
        default=None,
        description="Start time in ISO 8601 format",
        json_schema_extra={"format": "date-time"}
    )
    shard_total: Optional[int] = None
    shard_complete: Optional[int] = None
    shard_in_progress: Optional[int] = None
    shard_waiting: Optional[int] = None
    # Documents given up on, summed over the work items committed so far. These are null, never 0, when they
    # weren't counted: before shard setup finishes, or when failed_documents_count_error says why they couldn't be.
    documents_failed: Optional[int] = None
    documents_failed_non_retryable: Optional[int] = None
    documents_failed_retries_exhausted: Optional[int] = None
    # Every shard with a failed document, most failures first.
    shards_with_failures: Optional[List[ShardFailedDocuments]] = None
    # Why the failed documents couldn't be counted this time. While it's set, a backfill whose shards are all
    # done reports Running rather than Completed, since whether it finished with errors isn't known.
    failed_documents_count_error: Optional[str] = None

    @field_serializer('started', 'finished')
    def serialize_datetime(self, dt: Optional[datetime]) -> str | None:
        if dt:
            return dt.isoformat()
        return None

    @field_validator('started', 'finished', mode='before')
    @classmethod
    def parse_datetime(cls, v):
        if isinstance(v, str):
            return datetime.fromisoformat(v)
        return v


class DeepStatusNotYetAvailable(Exception):
    pass
