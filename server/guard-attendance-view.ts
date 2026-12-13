/** Explicit guard payloads do not expose pay, QR/manual credentials, or future worker columns. */
export function projectGuardAttendanceWorker(worker: any) {
  return {
    id: worker.id, code: worker.code, fullName: worker.fullName,
    nationalId: worker.nationalId, photoUrl: worker.photoUrl,
    status: worker.status, groupId: worker.groupId,
    groupName: worker.groupName, jobTitle: worker.jobTitle,
  };
}

export function projectGuardAttendanceEvent(event: any) {
  return { eventType: event.eventType, eventTime: event.eventTime };
}

/** Keep the shared administrative router type; guard responses contain only scanner filter labels. */
export function projectGuardGroup<T extends { id: number; name: string }>(group: T): T {
  return { id: group.id, name: group.name } as T;
}
