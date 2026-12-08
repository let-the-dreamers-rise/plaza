// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;
/// @dev Test double for the Binance Agent ID contract (soulbound ERC-721, tokenId = keccak(label)).
contract MockAgentID {
    mapping(uint256 => address) internal _owner;
    mapping(address => uint256) public balanceOf;
    function claim(string calldata label, address to) external {
        uint256 id = uint256(keccak256(bytes(label)));
        require(_owner[id] == address(0) && balanceOf[to] == 0, "taken");
        _owner[id] = to; balanceOf[to] = 1;
    }
    function burn(string calldata label) external {
        uint256 id = uint256(keccak256(bytes(label)));
        balanceOf[_owner[id]] = 0; delete _owner[id];
    }
    function ownerOf(uint256 id) external view returns (address o) { o = _owner[id]; require(o != address(0), "ERC721: invalid token ID"); }
}
