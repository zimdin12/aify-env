// The lease CLI, never the daemon, waits synchronously. A Win32 mutex belongs
// to the acquiring thread. Do not move its wait to a worker or await inside it.
import { createRequire } from 'node:module';
import { cpus } from 'node:os';
import { join } from 'node:path';

const INFINITE = 0xffffffff;
const QUERY = 0x1000, SYNCHRONIZE = 0x100000;
const WAIT_OBJECT = 0, WAIT_ABANDONED = 0x80, WAIT_TIMEOUT = 258;
const FILE_NOT_FOUND = 2, INVALID_PARAMETER = 87, MORE_DATA = 234;

export class WindowsLease {
  constructor() {
    if (process.platform !== 'win32') throw new Error('heavy-job leases require Windows');
    const koffi = createRequire(import.meta.url)('koffi');
    this.koffi = koffi;
    this.width = koffi.sizeof('void*');
    const dll = koffi.load('kernel32.dll');
    const api = signature => dll.func(signature);
    this.createMutex = api('void* __stdcall CreateMutexW(void*, int, str16)');
    this.unlock = api('int __stdcall ReleaseMutex(void*)');
    this.wait = api('uint32_t __stdcall WaitForSingleObject(void*, uint32_t)');
    this.lastError = api('uint32_t __stdcall GetLastError()');
    this.closeHandle = api('int __stdcall CloseHandle(void*)');
    this.createJob = api('void* __stdcall CreateJobObjectW(void*, str16)');
    this.openJob = api('void* __stdcall OpenJobObjectW(uint32_t, int, str16)');
    this.assign = api('int __stdcall AssignProcessToJobObject(void*, void*)');
    this.current = api('void* __stdcall GetCurrentProcess()');
    this.query = api('int __stdcall QueryInformationJobObject(void*, int, void*, uint32_t, void*)');
    this.limit = api('int __stdcall SetInformationJobObject(void*, int, void*, uint32_t)');
    this.memoryOf = api('int __stdcall K32GetProcessMemoryInfo(void*, void*, uint32_t)');
    this.inJob = api('int __stdcall IsProcessInJob(void*, void*, _Out_ int*)');
    this.openProcess = api('void* __stdcall OpenProcess(uint32_t, int, uint32_t)');
    this.times = api('int __stdcall GetProcessTimes(void*, void*, void*, void*, void*)');
    this.image = api('int __stdcall QueryFullProcessImageNameW(void*, uint32_t, void*, _Inout_ uint32_t*)');
    this.memoryStatus = api('int __stdcall GlobalMemoryStatusEx(void*)');
    this.waitMany = api('uint32_t __stdcall WaitForMultipleObjects(uint32_t, void**, int, uint32_t)');
    this.notifyChange = api('void* __stdcall FindFirstChangeNotificationW(str16, int, uint32_t)');
    this.closeChange = api('int __stdcall FindCloseChangeNotification(void*)');
    // SystemBootEnvironmentInformation starts with BootIdentifier, a GUID.
    const info = koffi.load('ntdll.dll').func('int __stdcall NtQuerySystemInformation(int, void*, uint32_t, void*)');
    const boot = Buffer.alloc(32);
    if (info(90, boot, boot.length, null) !== 0 || boot.subarray(0,16).equals(Buffer.alloc(16))) {
      throw new Error('cannot identify this Windows boot');
    }
    this.boot = boot.subarray(0,16).toString('hex');
    // CSIDL_COMMON_APPDATA, not HOME or an inherited per-process override.
    const folder = koffi.load('shell32.dll').func('int __stdcall SHGetFolderPathW(void*, int, void*, uint32_t, void*)');
    const buf = Buffer.alloc(520);
    if (folder(null, 35, null, 0, buf) !== 0) throw new Error('common app data unavailable');
    this.directory = join(buf.toString('utf16le').split('\0')[0], 'aify-env-leases');
  }

  require(value, what) {
    if (!value) throw new Error(`${what} failed: Windows ${this.lastError()}`);
    return value;
  }

  close(handle) { this.require(this.closeHandle(handle), 'CloseHandle'); }

  locked(name, action) {
    const mutex = this.require(this.createMutex(null, 0, name), 'CreateMutex');
    try {
      const answer = this.wait(mutex, INFINITE);
      if (answer !== WAIT_OBJECT && answer !== WAIT_ABANDONED) throw new Error('lease mutex unavailable');
      try { return action(); }
      finally { this.require(this.unlock(mutex), 'ReleaseMutex'); }
    } finally { this.close(mutex); }
  }

  job(name, access = 5) { // JOB_OBJECT_QUERY | JOB_OBJECT_ASSIGN_PROCESS
    const handle = this.openJob(access, 0, name);
    if (!handle && this.lastError() !== FILE_NOT_FOUND) throw new Error('lease job inaccessible');
    return handle;
  }

  contains(job, handle = this.current()) {
    const result = [0];
    this.require(this.inJob(handle, job, result), 'IsProcessInJob');
    return result[0] !== 0;
  }

  join(job) { this.require(this.assign(job, this.current()), 'AssignProcessToJobObject'); }

  // JobObjectBasicProcessIdList is two DWORDs followed by ULONG_PTRs.
  pids(job) {
    for (let count = 16; ; count *= 2) {
      const list = Buffer.alloc(8 + this.width * count);
      if (!this.query(job, 3, list, list.length, null)) {
        if (this.lastError() === MORE_DATA) continue;
        throw new Error('cannot enumerate lease members');
      }
      const length = list.readUInt32LE(4);
      if (length < list.readUInt32LE(0)) continue;
      return Array.from({ length }, (_, i) => this.width === 8
        ? Number(list.readBigUInt64LE(8 + 8*i)) : list.readUInt32LE(8 + 4*i));
    }
  }

  // Use one handle for membership, birth and any subsequent wait. No PID-only wait.
  process(pid, inspect) {
    const handle = this.openProcess(QUERY | SYNCHRONIZE, 0, pid);
    if (!handle && this.lastError() === INVALID_PARAMETER) return null;
    this.require(handle,'OpenProcess');
    try {
      const state = this.wait(handle, 0);
      if (state === WAIT_OBJECT) return null;
      if (state !== WAIT_TIMEOUT) throw new Error('process state unknown');
      const birth = Buffer.alloc(8), ignored = Buffer.alloc(8);
      this.require(this.times(handle, birth, ignored, ignored, ignored), 'GetProcessTimes');
      const started = birth.readBigUInt64LE().toString();
      const size = [32768], path = Buffer.alloc(2 * size[0]);
      const name = this.image(handle, 0, path, size) ? path.toString('utf16le',0,size[0]*2).split('\\').at(-1) : '';
      return inspect({ pid, started, name }, handle);
    } finally { this.close(handle); }
  }

  members(job) {
    return this.pids(job).map(pid => this.process(pid, (row, handle) => this.contains(job, handle) ? row : null)).filter(Boolean);
  }

  // JobObjectCpuRateControlInformation (15) is two DWORDs, flags and rate: enabled (1) with a hard cap (4), in
  // hundredths of a percent of all processors.
  rate(job) {
    const info = Buffer.alloc(8);
    this.require(this.query(job, 15, info, info.length, null), 'QueryInformationJobObject');
    return info.readUInt32LE(0) ? info.readUInt32LE(4) : 0;
  }

  capped(job) { return this.rate(job) > 0; }

  // Cap the processor time of a whole Job; 0 takes the cap off. A Job that is gone needs neither.
  cap(name, rate) {
    const job = this.job(name, 6); // JOB_OBJECT_SET_ATTRIBUTES | JOB_OBJECT_QUERY
    if (!job) return;
    try {
      if (this.rate(job) === rate) return; // Windows refuses to take off a cap that is not there
      const info = Buffer.alloc(8);
      info.writeUInt32LE(rate ? 5 : 0, 0);
      info.writeUInt32LE(rate, 4);
      this.require(this.limit(job, 15, info, info.length), 'SetInformationJobObject');
    } finally { this.close(job); }
  }

  // Memory these processes hold for themselves, in MiB. PROCESS_MEMORY_COUNTERS: WorkingSetSize at 16, PagefileUsage
  // (what they have committed) at 56. The working set includes shared pages, so it counts only up to the commit.
  usage(pids) {
    const sum = { physical: 0, commit: 0 };
    for (const pid of pids) {
      const handle = this.openProcess(QUERY, 0, pid);
      if (!handle) continue; // ended meanwhile, or not ours to see: nothing is claimed for it
      try {
        const info = Buffer.alloc(72);
        info.writeUInt32LE(info.length, 0);
        if (!this.memoryOf(handle, info, info.length)) continue;
        const commit = Number(info.readBigUInt64LE(56)) / 1048576;
        sum.commit += commit;
        sum.physical += Math.min(commit, Number(info.readBigUInt64LE(16)) / 1048576);
      } finally { this.close(handle); }
    }
    return { physical: Math.floor(sum.physical), commit: Math.floor(sum.commit) };
  }

  // One snapshot, in MiB. MEMORYSTATUSEX is two DWORDs, then ullTotalPhys, ullAvailPhys,
  // ullTotalPageFile (the commit limit) and ullAvailPageFile (commit still available).
  capacity() {
    const status = Buffer.alloc(64);
    status.writeUInt32LE(status.length, 0);
    this.require(this.memoryStatus(status), 'GlobalMemoryStatusEx');
    const mib = offset => Number(status.readBigUInt64LE(offset) / 1048576n);
    const cores = cpus().length;
    if (!(cores > 0)) throw new Error("cannot count this host's processors");
    return { cores, totalPhysical: mib(8), availablePhysical: mib(16), commitLimit: mib(24), availableCommit: mib(32) };
  }

  // A single-use signal for the next file created, deleted or renamed in folder.
  // FILE_NOTIFY_CHANGE_FILE_NAME = 1, not watching subfolders. Fails closed.
  watch(folder) {
    const handle = this.notifyChange(folder, 0, 1);
    if (!handle || BigInt.asIntN(this.width * 8, this.koffi.address(handle)) === -1n) {
      throw new Error(`cannot watch lease receipts: Windows ${this.lastError()}`);
    }
    return handle;
  }

  unwatch(handle) { this.require(this.closeChange(handle), 'FindCloseChangeNotification'); }

  // Returns once any of these processes has ended, or at once if one already has
  // or its PID now names another process, or once any of the extra handles is
  // signalled. WaitForMultipleObjects holds at most 64 objects: more is refused.
  waitAny(identities, extra = []) {
    if (identities.length + extra.length > 64) throw new Error('a lease wait holds at most 64 objects');
    const handles = [];
    try {
      for (const member of identities) {
        const handle = this.openProcess(QUERY | SYNCHRONIZE, 0, member.pid);
        if (!handle && this.lastError() === INVALID_PARAMETER) return;
        handles.push(this.require(handle, 'OpenProcess'));
        const birth = Buffer.alloc(8), ignored = Buffer.alloc(8);
        this.require(this.times(handle, birth, ignored, ignored, ignored), 'GetProcessTimes');
        if (birth.readBigUInt64LE().toString() !== member.started || this.wait(handle, 0) === WAIT_OBJECT) return;
      }
      const all = [...extra, ...handles];
      const answer = this.waitMany(all.length, all, 0, INFINITE);
      if (answer >= all.length && !(answer >= WAIT_ABANDONED && answer < WAIT_ABANDONED + all.length)) {
        throw new Error('lease wait failed');
      }
    } finally { for (const handle of handles) this.close(handle); }
  }

  waitFor(member) {
    this.process(member.pid, (row, handle) => {
      if (row.started === member.started && this.wait(handle, INFINITE) !== WAIT_OBJECT) throw new Error('lease wait failed');
    });
  }
}
