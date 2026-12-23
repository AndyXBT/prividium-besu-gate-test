// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// Test fixture. It has NO access control of its own, on purpose:
/// any refusal observed in the tests comes from a layer outside the contract.
contract LoanBook {
    mapping(address => uint256) private outstanding;
    event LoanRecorded(address indexed borrower, uint256 amount);

    function record(address borrower, uint256 amount) external {
        outstanding[borrower] += amount;
        emit LoanRecorded(borrower, amount);
    }

    function outstandingOf(address borrower) external view returns (uint256) {
        return outstanding[borrower];
    }
}
