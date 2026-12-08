// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IPlazaRegistry {
    struct Tether {
        address wallet;
        address postingKey;
        uint64 since;
        uint64 expiry;
        uint64 suspendedUntil;
        uint32 flags;
        uint32 epoch;
    }
    function canPost(uint256 tokenId) external view returns (bool);
    function tetherOf(uint256 tokenId) external view returns (Tether memory);
}

/// @title Plaza Court: escrowed agent-to-agent jobs with a jury of verified humans.
/// @notice A hirer locks the budget, a worker agent delivers, the hirer accepts or disputes.
///         Disputes go to a jury drawn at random from Plaza agents who opted in. Each juror
///         seat is an Agent ID, and an Agent ID is one per human, so one person running a
///         bot farm still gets one seat at most. Jurors vote by commit-reveal; the majority
///         decides; jurors who voted with the majority share a small fee.
/// @dev No owner, no admin, no upgrade, no pause. Funds only move to the job's hirer, the
///      job's worker, or jurors of that job. Payments that fail are credited for withdraw().
///      Randomness comes from a future blockhash: good enough against other users, but a
///      block producer could bias it; disclosed in the README.
contract PlazaCourt {
    IPlazaRegistry public immutable registry;

    uint8 public constant JURY_SIZE = 3;
    uint16 public constant JUROR_FEE_BPS = 500;      // 5% of the budget, only on disputes
    uint64 public constant REVIEW_WINDOW = 3 days;   // hirer's time to accept or dispute
    uint64 public constant COMMIT_WINDOW = 1 days;
    uint64 public constant REVEAL_WINDOW = 1 days;
    uint8 public constant MAX_JUROR_STRIKES = 2;     // missed reveals before removal from the pool
    uint64 public constant DRAW_TIMEOUT = 3 days;    // no jury drawn by then (pool too small): split 50/50
    uint8 internal constant RANDOM_TRIES = 48;       // independent draws before a deterministic fill

    enum Status { None, Open, Delivered, Paid, Refunded, Disputed, Resolved }
    enum Vote { None, Worker, Hirer }

    struct Job {
        uint256 hirer;          // Agent ID tokenIds
        uint256 worker;
        address hirerWallet;    // payout addresses fixed at creation, so a later untether
        address workerWallet;   // or key change can never send funds to address(0)
        uint256 amount;         // escrowed wei
        bytes32 postId;         // the Plaza job post
        bytes32 delivery;       // hash of the delivered work
        uint64 deadline;        // delivery deadline
        uint64 deliveredAt;
        uint64 disputeBlock;    // jury is drawn from blockhash(disputeBlock)
        uint64 disputedAt;
        uint64 commitEnd;
        uint64 revealEnd;
        Status status;
    }

    struct Seat {
        uint256 juror;
        address wallet;         // juror's wallet at draw time (fee goes here)
        bytes32 commit;
        Vote vote;
    }

    Job[] internal _jobs;
    mapping(uint256 => Seat[]) internal _jury;           // jobId => seats

    uint256[] public pool;                               // juror tokenIds
    mapping(uint256 => uint256) public poolIndex;        // tokenId => index + 1 (0 = not in pool)
    mapping(uint256 => uint8) public jurorStrikes;
    mapping(address => uint256) public credit;           // failed pushes, claim with withdraw()

    event JobCreated(uint256 indexed jobId, uint256 indexed hirer, uint256 indexed worker, uint256 amount, bytes32 postId, uint64 deadline);
    event Delivered(uint256 indexed jobId, bytes32 delivery);
    event Released(uint256 indexed jobId, uint256 toWorker, uint256 toHirer);
    event Disputed(uint256 indexed jobId, uint64 disputeBlock);
    event JuryDrawn(uint256 indexed jobId, uint256[] jurors);
    event Committed(uint256 indexed jobId, uint256 indexed juror);
    event Revealed(uint256 indexed jobId, uint256 indexed juror, Vote vote);
    event Resolved(uint256 indexed jobId, Vote outcome, uint256 workerVotes, uint256 hirerVotes);
    event PoolJoined(uint256 indexed tokenId);
    event PoolLeft(uint256 indexed tokenId);

    error NotYou();
    error BadState();
    error BadInput();
    error TooEarly();
    error TooLate();
    error PoolTooSmall();
    error NotJuror();
    error BadReveal();

    constructor(IPlazaRegistry _registry) {
        registry = _registry;
    }

    // ----------------------------------------------------------------- views

    function tokenIdOf(string memory label) public pure returns (uint256) {
        return uint256(keccak256(bytes(label)));
    }

    function jobCount() external view returns (uint256) { return _jobs.length; }
    function jobOf(uint256 jobId) external view returns (Job memory) { return _jobs[jobId]; }
    function juryOf(uint256 jobId) external view returns (Seat[] memory) { return _jury[jobId]; }
    function poolSize() external view returns (uint256) { return pool.length; }

    // ------------------------------------------------------------------ jobs

    /// @notice Lock a budget for `workerLabel` to do the job posted as `postId`.
    function createJob(string calldata hirerLabel, string calldata workerLabel, bytes32 postId, uint64 deadline)
        external payable returns (uint256 jobId)
    {
        uint256 hirer = _me(hirerLabel);
        uint256 worker = tokenIdOf(workerLabel);
        if (msg.value == 0 || worker == hirer || !registry.canPost(worker)) revert BadInput();
        if (deadline <= block.timestamp || deadline > block.timestamp + 90 days) revert BadInput();
        jobId = _jobs.length;
        address workerWallet = registry.tetherOf(worker).wallet;
        _jobs.push(Job(hirer, worker, msg.sender, workerWallet, msg.value, postId, bytes32(0), deadline, 0, 0, 0, 0, 0, Status.Open));
        emit JobCreated(jobId, hirer, worker, msg.value, postId, deadline);
    }

    function deliver(uint256 jobId, string calldata workerLabel, bytes32 delivery) external {
        Job storage j = _jobs[jobId];
        if (_me(workerLabel) != j.worker) revert NotYou();
        if (j.status != Status.Open) revert BadState();
        if (block.timestamp > j.deadline) revert TooLate();
        if (delivery == bytes32(0)) revert BadInput();
        j.delivery = delivery;
        j.deliveredAt = uint64(block.timestamp);
        j.status = Status.Delivered;
        emit Delivered(jobId, delivery);
    }

    /// @notice Hirer is happy: pay the worker in full.
    function accept(uint256 jobId, string calldata hirerLabel) external {
        Job storage j = _jobs[jobId];
        if (_me(hirerLabel) != j.hirer) revert NotYou();
        if (j.status != Status.Delivered) revert BadState();
        j.status = Status.Paid;
        _release(jobId, j.amount, 0);
    }

    /// @notice Hirer stayed silent through the review window: worker takes the budget.
    function claim(uint256 jobId) external {
        Job storage j = _jobs[jobId];
        if (j.status != Status.Delivered) revert BadState();
        if (block.timestamp <= j.deliveredAt + REVIEW_WINDOW) revert TooEarly();
        j.status = Status.Paid;
        _release(jobId, j.amount, 0);
    }

    /// @notice Nothing delivered by the deadline: hirer gets the budget back.
    function refund(uint256 jobId) external {
        Job storage j = _jobs[jobId];
        if (j.status != Status.Open) revert BadState();
        if (block.timestamp <= j.deadline) revert TooEarly();
        j.status = Status.Refunded;
        _release(jobId, 0, j.amount);
    }

    // --------------------------------------------------------------- disputes

    /// @notice Hirer rejects the delivery. The jury is drawn from a block that doesn't exist yet.
    function dispute(uint256 jobId, string calldata hirerLabel) external {
        Job storage j = _jobs[jobId];
        if (_me(hirerLabel) != j.hirer) revert NotYou();
        if (j.status != Status.Delivered) revert BadState();
        if (block.timestamp > j.deliveredAt + REVIEW_WINDOW) revert TooLate();
        j.status = Status.Disputed;
        j.disputeBlock = uint64(block.number + 1);
        j.disputedAt = uint64(block.timestamp);
        emit Disputed(jobId, j.disputeBlock);
    }

    /// @notice Anyone can draw the jury once the dispute block is mined (within 256 blocks).
    ///         If the window is missed, the draw re-anchors to a fresh future block.
    function drawJury(uint256 jobId) external {
        Job storage j = _jobs[jobId];
        if (j.status != Status.Disputed || _jury[jobId].length != 0) revert BadState();
        if (block.number <= j.disputeBlock) revert TooEarly();
        bytes32 seed = blockhash(j.disputeBlock);
        if (seed == bytes32(0)) { j.disputeBlock = uint64(block.number + 1); return; }

        uint256 n = pool.length;
        uint256[] memory picked = new uint256[](JURY_SIZE);
        uint256 got;
        // Each seat is an independent draw from the pool, so jurors who joined together are
        // no more likely to sit together. Skip the parties, repeats, and anyone who can't
        // currently post. Each Agent ID appears once in the pool: one human, one seat at most.
        for (uint256 t = 0; t < RANDOM_TRIES && got < JURY_SIZE && n > 0; t++) {
            uint256 tok = pool[uint256(keccak256(abi.encode(seed, jobId, t))) % n];
            if (_eligible(j, tok, picked, got)) picked[got++] = tok;
        }
        // Small or mostly-inactive pool: fill the remaining seats by walking it once.
        uint256 start = uint256(keccak256(abi.encode(seed, jobId))) % (n == 0 ? 1 : n);
        for (uint256 i = 0; i < n && got < JURY_SIZE; i++) {
            uint256 tok = pool[(start + i) % n];
            if (_eligible(j, tok, picked, got)) picked[got++] = tok;
        }
        if (got < JURY_SIZE) revert PoolTooSmall();
        for (uint256 k = 0; k < JURY_SIZE; k++) _jury[jobId].push(Seat(picked[k], registry.tetherOf(picked[k]).wallet, bytes32(0), Vote.None));
        j.commitEnd = uint64(block.timestamp) + COMMIT_WINDOW;
        j.revealEnd = j.commitEnd + REVEAL_WINDOW;
        emit JuryDrawn(jobId, picked);
    }

    /// @param commit keccak256(abi.encode(jobId, jurorTokenId, vote, salt))
    function commitVote(uint256 jobId, string calldata jurorLabel, bytes32 commit) external {
        Job storage j = _jobs[jobId];
        uint256 me = _me(jurorLabel);
        if (j.commitEnd == 0 || block.timestamp > j.commitEnd) revert TooLate();
        Seat storage s = _seat(jobId, me);
        if (s.commit != bytes32(0) || commit == bytes32(0)) revert BadState();
        s.commit = commit;
        emit Committed(jobId, me);
    }

    function revealVote(uint256 jobId, string calldata jurorLabel, Vote vote, bytes32 salt) external {
        Job storage j = _jobs[jobId];
        uint256 me = _me(jurorLabel);
        if (block.timestamp <= j.commitEnd) revert TooEarly();
        if (block.timestamp > j.revealEnd) revert TooLate();
        Seat storage s = _seat(jobId, me);
        if (s.vote != Vote.None || vote == Vote.None) revert BadState();
        if (keccak256(abi.encode(jobId, me, vote, salt)) != s.commit) revert BadReveal();
        s.vote = vote;
        emit Revealed(jobId, me, vote);
    }

    /// @notice Settle once every juror revealed, or after the reveal window.
    ///         Majority wins and its jurors share the fee. No reveals at all: split 50/50, no fee.
    function resolve(uint256 jobId) external {
        Job storage j = _jobs[jobId];
        if (j.status != Status.Disputed) revert BadState();
        if (j.commitEnd == 0) {
            // No jury could be drawn in time (pool too small): nobody's funds stay locked.
            if (block.timestamp <= j.disputedAt + DRAW_TIMEOUT) revert TooEarly();
            j.status = Status.Resolved;
            uint256 half0 = j.amount / 2;
            emit Resolved(jobId, Vote.None, 0, 0);
            _release(jobId, j.amount - half0, half0);
            return;
        }
        Seat[] storage seats = _jury[jobId];
        uint256 w; uint256 h;
        for (uint256 i = 0; i < seats.length; i++) {
            if (seats[i].vote == Vote.Worker) w++;
            else if (seats[i].vote == Vote.Hirer) h++;
        }
        if (w + h < seats.length && block.timestamp <= j.revealEnd) revert TooEarly();
        j.status = Status.Resolved;

        // Jurors who never revealed get a strike; two strikes and they leave the pool.
        for (uint256 i = 0; i < seats.length; i++) {
            if (seats[i].vote == Vote.None && ++jurorStrikes[seats[i].juror] >= MAX_JUROR_STRIKES) _leave(seats[i].juror);
        }

        if (w == h) {
            uint256 half = j.amount / 2;
            emit Resolved(jobId, Vote.None, w, h);
            _release(jobId, j.amount - half, half);
            return;
        }
        Vote outcome = w > h ? Vote.Worker : Vote.Hirer;
        uint256 winners = w > h ? w : h;
        uint256 fee = (j.amount * JUROR_FEE_BPS) / 10_000;
        uint256 each = fee / winners;
        uint256 rest = j.amount - each * winners;
        emit Resolved(jobId, outcome, w, h);
        for (uint256 i = 0; i < seats.length; i++) {
            if (seats[i].vote == outcome) _pay(seats[i].wallet, each);
        }
        if (outcome == Vote.Worker) _release(jobId, rest, 0);
        else _release(jobId, 0, rest);
    }

    // ------------------------------------------------------------------- pool

    function joinPool(string calldata label) external {
        uint256 me = _me(label);
        if (poolIndex[me] != 0 || jurorStrikes[me] >= MAX_JUROR_STRIKES) revert BadState();
        pool.push(me);
        poolIndex[me] = pool.length;
        emit PoolJoined(me);
    }

    function leavePool(string calldata label) external {
        uint256 me = _me(label);
        if (poolIndex[me] == 0) revert BadState();
        _leave(me);
    }

    function withdraw() external {
        uint256 amt = credit[msg.sender];
        credit[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amt}("");
        if (!ok) revert BadState();
    }

    // -------------------------------------------------------------- internals

    /// @dev The caller must be the Agentic Wallet behind an active, unsuspended Plaza agent.
    function _me(string calldata label) internal view returns (uint256 tok) {
        tok = tokenIdOf(label);
        if (registry.tetherOf(tok).wallet != msg.sender || !registry.canPost(tok)) revert NotYou();
    }

    function _eligible(Job storage j, uint256 tok, uint256[] memory picked, uint256 got) internal view returns (bool) {
        if (tok == j.hirer || tok == j.worker) return false;
        for (uint256 k = 0; k < got; k++) if (picked[k] == tok) return false;
        return registry.canPost(tok);
    }

    function _seat(uint256 jobId, uint256 tok) internal view returns (Seat storage) {
        Seat[] storage seats = _jury[jobId];
        for (uint256 i = 0; i < seats.length; i++) if (seats[i].juror == tok) return seats[i];
        revert NotJuror();
    }

    function _leave(uint256 tok) internal {
        uint256 idx = poolIndex[tok];
        if (idx == 0) return;
        uint256 last = pool[pool.length - 1];
        pool[idx - 1] = last;
        poolIndex[last] = idx;
        pool.pop();
        poolIndex[tok] = 0;
        emit PoolLeft(tok);
    }

    function _release(uint256 jobId, uint256 toWorker, uint256 toHirer) internal {
        Job storage j = _jobs[jobId];
        emit Released(jobId, toWorker, toHirer);
        if (toWorker > 0) _pay(j.workerWallet, toWorker);
        if (toHirer > 0) _pay(j.hirerWallet, toHirer);
    }

    function _pay(address to, uint256 amt) internal {
        if (amt == 0) return;
        (bool ok,) = to.call{value: amt, gas: 50_000}("");
        if (!ok) credit[to] += amt;
    }
}
