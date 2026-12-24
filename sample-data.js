/**
 * Realistic sample dataset structured like the user's Striver's A2Z DSA repo.
 * Includes edge cases from the screenshots:
 *  - Multiple .cpp files sharing one lecture number (Binary Search #47)
 *  - Note typo `109-node.md` instead of `109-note.md`
 *  - Note-only file with space `111-BST note.md`
 */
window.DSA_SAMPLE_FILES = [
  // Arrays
  {
    path: "Arrays/17-largest-element.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

int largestElement(const vector<int>& arr) {
    int best = arr[0];
    for (int i = 1; i < (int)arr.size(); i++) {
        if (arr[i] > best) best = arr[i];
    }
    return best;
}`
  },
  {
    path: "Arrays/17-note.md",
    content: `# Largest Element in an Array

## Optimal Approach
Single linear pass keeping track of the running maximum \`best\`.

- **Time Complexity:** \`O(n)\`
- **Space Complexity:** \`O(1)\`

## Edge Cases
- All negative elements (initialize \`best = arr[0]\`, never \`0\`).
- Single element array.`
  },
  {
    path: "Arrays/18-rotate-array.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

void rotateLeftByK(vector<int>& arr, int k) {
    int n = arr.size();
    k %= n;
    reverse(arr.begin(), arr.begin() + k);
    reverse(arr.begin() + k, arr.end());
    reverse(arr.begin(), arr.end());
}`
  },
  {
    path: "Arrays/18-note.md",
    content: `# Left Rotate Array by K Places

## Reversal Trick
1. Normalize \`k = k % n\`.
2. Reverse first \`k\` elements.
3. Reverse remaining \`n - k\` elements.
4. Reverse the entire array.

- **Time:** \`O(n)\` · **Space:** \`O(1)\`

> Works in-place without extra buffer.`
  },
  {
    path: "Arrays/20-Longest-subarray-with-sum-k.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

int longestSubarraySumK(const vector<int>& arr, long long k) {
    unordered_map<long long, int> firstSeen;
    long long sum = 0;
    int maxLen = 0;
    for (int i = 0; i < (int)arr.size(); i++) {
        sum += arr[i];
        if (sum == k) maxLen = max(maxLen, i + 1);
        if (firstSeen.count(sum - k)) {
            maxLen = max(maxLen, i - firstSeen[sum - k]);
        }
        if (!firstSeen.count(sum)) firstSeen[sum] = i;
    }
    return maxLen;
}`
  },
  {
    path: "Arrays/20-note.md",
    content: `# Longest Subarray with Sum K

- **Positives + negatives + zeros:** Prefix sum + hash map (\`O(n)\` time, \`O(n)\` space). Only store the **first** occurrence of each prefix sum so length is maximized.
- **Only positives / zeros:** Sliding window (\`O(n)\` time, \`O(1)\` space).`
  },
  {
    path: "Arrays/21-twosum.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

vector<int> twoSum(const vector<int>& nums, int target) {
    unordered_map<int, int> seen;
    for (int i = 0; i < (int)nums.size(); i++) {
        int need = target - nums[i];
        if (seen.count(need)) return {seen[need], i};
        seen[nums[i]] = i;
    }
    return {-1, -1};
}`
  },
  {
    path: "Arrays/21-note.md",
    content: `# Two Sum

## Two Variants
1. **Return Yes/No:** Sort + two pointers (\`O(n log n)\`, \`O(1)\` extra space).
2. **Return indices:** Hash map lookup (\`O(n)\` average time, \`O(n)\` space).`
  },
  {
    path: "Arrays/22-sort0-1-2.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

void sortColors(vector<int>& a) {
    int low = 0, mid = 0, high = (int)a.size() - 1;
    while (mid <= high) {
        if (a[mid] == 0) swap(a[low++], a[mid++]);
        else if (a[mid] == 1) mid++;
        else swap(a[mid], a[high--]);
    }
}`
  },
  {
    path: "Arrays/22-note.md",
    content: `# Dutch National Flag (Sort 0s, 1s, 2s)

Maintain 3 pointers: \`low\`, \`mid\`, \`high\`.
- \`[0 .. low-1]\` → all \`0\`
- \`[low .. mid-1]\` → all \`1\`
- \`[mid .. high]\` → unsorted
- \`[high+1 .. n-1]\` → all \`2\`

Do **not** increment \`mid\` after swapping with \`high\` because the incoming element is still unseen.`
  },

  // Binary Search
  {
    path: "Binary Search/45-binary-search.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

int binarySearch(const vector<int>& a, int target) {
    int low = 0, high = (int)a.size() - 1;
    while (low <= high) {
        int mid = low + (high - low) / 2;
        if (a[mid] == target) return mid;
        if (a[mid] < target) low = mid + 1;
        else high = mid - 1;
    }
    return -1;
}`
  },
  {
    path: "Binary Search/45-note.md",
    content: `# Binary Search Foundation

Always use \`mid = low + (high - low) / 2\` to avoid integer overflow.

- Search space: closed interval \`[low, high]\`.
- Stop when \`low > high\`.
- **Time:** \`O(log n)\` · **Space:** \`O(1)\`.`
  },
  {
    path: "Binary Search/47-first-last-occurense-and-count.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

pair<int, int> firstAndLast(const vector<int>& a, int x) {
    int lb = lower_bound(a.begin(), a.end(), x) - a.begin();
    if (lb == (int)a.size() || a[lb] != x) return {-1, -1};
    int ub = upper_bound(a.begin(), a.end(), x) - a.begin();
    return {lb, ub - 1};
}`
  },
  {
    path: "Binary Search/47-search-rorate-array-noDuplicates.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

int searchRotated(const vector<int>& a, int target) {
    int low = 0, high = (int)a.size() - 1;
    while (low <= high) {
        int mid = low + (high - low) / 2;
        if (a[mid] == target) return mid;
        if (a[low] <= a[mid]) {
            if (a[low] <= target && target <= a[mid]) high = mid - 1;
            else low = mid + 1;
        } else {
            if (a[mid] <= target && target <= a[high]) low = mid + 1;
            else high = mid - 1;
        }
    }
    return -1;
}`
  },
  {
    path: "Binary Search/47-note.md",
    content: `# First/Last Occurrence & Search in Rotated Sorted Array

## 1. First & Last Occurrence
- Use \`lower_bound(x)\` for the first index.
- Use \`upper_bound(x) - 1\` for the last index.
- Total count = \`last - first + 1\`.

## 2. Rotated Array (No Duplicates)
At every step, **at least one half** (\`[low..mid]\` or \`[mid..high]\`) is guaranteed to be sorted.
Check which half is sorted, then check if \`target\` lies inside that sorted range.`
  },
  {
    path: "Binary Search/50-min-rotatedarray.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

int findMin(const vector<int>& a) {
    int low = 0, high = (int)a.size() - 1;
    int ans = INT_MAX;
    while (low <= high) {
        int mid = low + (high - low) / 2;
        if (a[low] <= a[mid]) {
            ans = min(ans, a[low]);
            low = mid + 1;
        } else {
            ans = min(ans, a[mid]);
            high = mid - 1;
        }
    }
    return ans;
}`
  },
  {
    path: "Binary Search/50-note.md",
    content: `# Minimum in Rotated Sorted Array

If the left half is sorted, its minimum is \`a[low]\` — record it and discard the left half.
Otherwise the right half is sorted, so record \`a[mid]\` and discard the right half.`
  },

  // Binary Tree and BST
  {
    path: "Binary Tree and BST/102-distance-at-k.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

// 1. BFS to record parent pointers in unordered_map<TreeNode*, TreeNode*>
// 2. BFS from target node moving to left, right, and parent until distance == k.`
  },
  {
    path: "Binary Tree and BST/102-note.md",
    content: `# All Nodes Distance K in Binary Tree

A tree is acyclic, so once we map every node to its \`parent\`, we can treat it like an undirected graph.

1. Run BFS from \`root\` to fill \`parent[child] = node\`.
2. Run BFS from \`target\` with a \`visited\` set, expanding \`left\`, \`right\`, and \`parent\`.
3. Stop when \`dist == k\`; everything left in the queue is the answer.`
  },
  {
    path: "Binary Tree and BST/109-morris-traversal.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

// Inorder Morris Traversal in O(n) time and O(1) extra space.
// Temporarily thread the inorder predecessor's right pointer to curr.`
  },
  {
    path: "Binary Tree and BST/109-node.md",
    content: `# Morris Traversal (O(1) Space)

> Note filename intentionally uses \`109-node.md\` to show automatic matching by lecture number.

## Key Idea
Instead of a recursion stack, temporarily link the rightmost node of \`curr->left\` back to \`curr\`.

- If thread doesn't exist → create thread, move left.
- If thread already exists → remove thread, visit \`curr\`, move right.`
  },
  {
    path: "Binary Tree and BST/111-BST note.md",
    content: `# Binary Search Tree (BST) Fundamentals

> Note-only entry (no \`.cpp\` file) with a space in the filename.

- For every node: \`left subtree < node->val < right subtree\`.
- **Inorder traversal** of a BST is always strictly sorted.
- Search / Insert / Delete take \`O(h)\` time (\`O(log n)\` when balanced).`
  },
  {
    path: "Binary Tree and BST/112-search-in-bst.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

struct TreeNode {
    int val;
    TreeNode *left, *right;
};

TreeNode* searchBST(TreeNode* root, int val) {
    while (root && root->val != val) {
        root = (val < root->val) ? root->left : root->right;
    }
    return root;
}`
  },
  {
    path: "Binary Tree and BST/112-note.md",
    content: `# Search in a BST

Compare \`val\` with \`root->val\`:
- Smaller → go \`left\`.
- Larger → go \`right\`.
- Equal or null → return \`root\`.

Iterative version uses \`O(1)\` space.`
  },

  // DP & Graphs
  {
    path: "DP/70-climbing-stairs.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

int climbStairs(int n) {
    if (n <= 2) return n;
    int prev2 = 1, prev1 = 2;
    for (int i = 3; i <= n; i++) {
        int cur = prev1 + prev2;
        prev2 = prev1;
        prev1 = cur;
    }
    return prev1;
}`
  },
  {
    path: "DP/70-note.md",
    content: `# Climbing Stairs (1D DP)

Recurrence: \`dp[i] = dp[i - 1] + dp[i - 2]\`.

Space-optimize from \`O(n)\` array down to two variables (\`prev1\`, \`prev2\`).`
  },
  {
    path: "Graphs/120-bfs-traversal.cpp",
    content: `#include <bits/stdc++.h>
using namespace std;

vector<int> bfsOfGraph(int V, const vector<vector<int>>& adj) {
    vector<int> vis(V, 0), order;
    queue<int> q;
    vis[0] = 1;
    q.push(0);
    while (!q.empty()) {
        int node = q.front(); q.pop();
        order.push_back(node);
        for (int nxt : adj[node]) {
            if (!vis[nxt]) {
                vis[nxt] = 1;
                q.push(nxt);
            }
        }
    }
    return order;
}`
  },
  {
    path: "Graphs/120-note.md",
    content: `# BFS Traversal of a Graph

Mark nodes visited **when pushing to the queue** (not when popping) to avoid pushing duplicates.

- **Time:** \`O(V + 2E)\` · **Space:** \`O(V)\`.`
  }
];
