// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @dev Test-only hostile wallet. It owns an Agent ID and acts through exec().
///      On receiving BNB it can accept, revert, re-enter a target, or burn gas.
contract AttackWallet {
    enum Mode { Accept, Revert, Reenter, GasBomb }
    Mode public mode;
    address public target;
    bytes public reenterData;
    uint256 public reentries;

    function setMode(Mode m, address t, bytes calldata data) external {
        mode = m; target = t; reenterData = data;
    }

    function exec(address to, uint256 value, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = to.call{value: value}(data);
        if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        return ret;
    }

    receive() external payable {
        if (mode == Mode.Revert) revert("no thanks");
        if (mode == Mode.Reenter && reentries < 3) {
            reentries++;
            (bool ok,) = target.call(reenterData);
            ok; // the outer call must not depend on this succeeding
        }
        if (mode == Mode.GasBomb) { while (true) {} }
    }
}
